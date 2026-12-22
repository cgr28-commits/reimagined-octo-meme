/**
 * Booking change requests: the customer's side (send, withdraw, answer an alternative, pay) and the owner's
 * side (see, price, approve, reject, offer an alternative). Owner brief, 21 Dec 2026.
 *
 * Rules enforced here, whatever the browser sends:
 *  - a customer never changes a booking; they only ever create a request;
 *  - only the owner's key can approve, reject or offer an alternative;
 *  - an alternative needs the customer's acceptance before anything changes;
 *  - extra money is asked for only after approval, and the change is written only once Stripe confirms it;
 *  - a refund is recorded as due only when the owner ticks it, and is still sent from the refund form;
 *  - no change ever extends the cancellation deadline or makes a booking refundable again;
 *  - rejected, withdrawn, declined, expired or unpaid: the original booking is untouched.
 */
import { outstandingBalanceGbp, settleLowerFare } from "../shared/deposit-card-balance";
import {
  applyBookingChange,
  bookingChangeCustomerMessage,
  bookingChangeDiffs,
  changeOfferExpiry,
  bookingChangeStatusLabel,
  changesTheJourney,
  generateBookingChangeId,
  isBookingChangeActive,
  money,
  movesThePickup,
  nextConfirmedPickup,
  needsDirectContactLate,
  parseBookingChange,
  pendingChangeExpiry,
  requestedTimeHasPassed,
  type BookingChangeConflicts,
  type BookingChangeFields,
  type BookingChangeJourney,
  type BookingChangeOffer,
  type BookingChangePricing,
  type BookingChangeRequest,
} from "../shared/booking-change";
import {
  WITHIN_24H_AMENDMENT_BODY,
  WITHIN_24H_AMENDMENT_HEADLINE,
  buildHigherFarePendingAmendment,
} from "../shared/booking-amendment";
import { corsHeaders } from "../shared/google-places";
import { occupancyClaimsForBooking } from "../shared/booking-occupancy";
import {
  buildLowerFareAmendmentFareNote,
  grossAmountCollectedOf,
  netAmountRetainedOf,
  refundDueToAlignWithJourneyFare,
  type PaidBookingRecord,
} from "../shared/paid-booking-record";
import { RETURN_OFFER_CONFIG } from "../shared/return-offer";
import { cancellationStanding, onlyMinorChangesOnline } from "../shared/cancellation-deadline";
import { formatUkDateTime, formatUkInstant } from "../shared/uk-time";
import { expireStripeCheckoutSession, isStripeCheckoutId, retrieveStripeCheckoutSession } from "../shared/stripe-payments";
import { journeyStatusOf } from "../shared/tracking";
import { VEHICLE_TYPES } from "../../../src/lib/data";
import { createOrReuseAmendmentTopUpCheckout } from "./amendment-topup";
import { airportFieldsForAddresses, amendedBookingFields, commitBookingAmendment, type AmendmentCommitEnv } from "./booking-amendment-commit";
import {
  APPLYING_STALE_MS,
  alertOwnerOfBookingChange,
  bookingChangeStore,
  emailCustomerAboutChange,
  type BookingChangeEnv,
} from "./booking-change-store";
import type { ReservationsNamespace } from "./booking-reservations-do";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import type { MainQuoteEnv } from "./main-quote-pricing";
import { loadOwnerPricingOrDefault } from "./owner-pricing-handlers";
import {
  ensureManageBookingToken,
  getPaidBookingRecord,
  getPaidBookingRecordByManageToken,
  resolvePaidBookingForCustomerLookup,
  updatePaidBookingFields,
} from "./paid-booking-store";
import { getPendingCheckout } from "./pending-checkout-store";
import { routeFieldsAfterAddressChange } from "./route-remeasure";
import { buildAuthoritativeSavedQuotePricing } from "./saved-quote-handlers";
import { findTrackingJobsByPaymentReference } from "./tracking-store";
import { whatsAppRecipient } from "./whatsapp-templates";

export type ChangeRequestEnv = BookingChangeEnv &
  DriverAuthEnv &
  Omit<AmendmentCommitEnv, "TRACKING_STORE"> &
  NonNullable<MainQuoteEnv> & {
    TRACKING_STORE?: KVNamespace;
    BOOKING_RESERVATIONS?: ReservationsNamespace;
    PAYMENT_PROVIDER?: string;
    STRIPE_SECRET_KEY?: string;
    STRIPE_TEST_EMAILS?: string;
    SUMUP_API_KEY?: string;
    SUMUP_MERCHANT_CODE?: string;
  };
type ReadyEnv = ChangeRequestEnv & { TRACKING_STORE: KVNamespace; BOOKING_CHANGES: DurableObjectNamespace };

const MAX_REQUESTS_PER_DAY = 8;
const NOT_FOUND = "We could not find a booking with that reference and email.";
const TRY_AGAIN = "We couldn’t do that just now. Your booking has not been changed. Please try again, or contact us.";
const MOVED_ON = "This request has changed since you opened it. Please check the latest details and try again.";

const round = (n: number) => Math.round(n * 100) / 100;

function json(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(origin) },
  });
}

function ready(env: ChangeRequestEnv): env is ReadyEnv {
  return Boolean(env.TRACKING_STORE && env.BOOKING_CHANGES);
}

export function bookingJourneyOf(b: PaidBookingRecord): BookingChangeJourney {
  return {
    tripDate: b.tripDate ?? "",
    tripTime: (b.tripTime ?? "").slice(0, 5),
    pickupLabel: b.pickupLabel ?? "",
    dropoffLabel: b.dropoffLabel ?? "",
    returnJourney: Boolean(b.returnJourney),
    returnDate: b.returnDate ?? "",
    returnTime: (b.returnTime ?? "").slice(0, 5),
    passengers: b.passengers ?? 1,
    suitcases: b.suitcases ?? 0,
    childSeats: b.childSeats ?? 0,
    childSeatNotes: b.childSeatNotes ?? "",
    flightNumber: b.flightNumber ?? "",
    returnFlightNumber: b.returnFlightNumber ?? "",
    mobileNumber: b.mobileNumber ?? "",
    vehicle: b.vehicle ?? "",
    notes: b.notes ?? "",
  };
}

/** Why this booking can no longer be changed, or null. */
export async function bookingClosedReason(store: KVNamespace, b: PaidBookingRecord): Promise<string | null> {
  if (b.status === "cancelled" || b.status === "refunded" || b.operationalStatus === "cancelled" || b.paymentStatus === "fully_refunded") {
    return "This booking has been cancelled, so it can’t be changed.";
  }
  if (b.operationalStatus === "unsuccessful_pickup") return "This booking is closed and can’t be changed online. Please contact us.";
  const jobs = await findTrackingJobsByPaymentReference(store, b.paymentReference);
  if (jobs.some((j) => journeyStatusOf(j) === "unsuccessful_pickup")) return "This booking is closed and can’t be changed online. Please contact us.";
  const outbound = jobs.find((j) => j.journeyLeg !== "return");
  if (outbound && journeyStatusOf(outbound) === "completed" && !b.returnJourney) return "This journey has already been completed, so it can’t be changed.";
  if (!nextConfirmedPickup(bookingJourneyOf(b))) return "The pickup time on this booking has passed, so it can’t be changed online. Please message us on WhatsApp.";
  return null;
}

/** Changes in the booking's own field names, ready to save. Only what was agreed. */
function proposedFields(original: BookingChangeJourney, changes: BookingChangeFields): Record<string, string | number | boolean | null | undefined> {
  const { otherRequirements, ...rest } = changes;
  return { ...rest, ...(otherRequirements ? { notes: applyBookingChange(original, changes).notes } : {}) };
}

/** Today's website price for the changed journey, with the booking's own 5% loyalty offer kept. */
export async function priceBookingChange(env: ReadyEnv, booking: PaidBookingRecord, changes: BookingChangeFields): Promise<BookingChangePricing> {
  const previousFare = round(Number(booking.amount) || 0);
  const calculatedAt = new Date().toISOString();
  const outstanding = outstandingBalanceGbp(booking);
  const owed = outstanding > 0 ? { outstandingBalance: outstanding } : {};
  const same: BookingChangePricing = { ok: true, previousFare, recalculatedFare: previousFare, difference: 0, potentialRefund: 0, ...owed, calculatedAt };
  if (!changesTheJourney(changes)) return same;
  const failed = (message: string): BookingChangePricing => ({ ...same, ok: false, message });
  if (booking.bookingType === "bespoke") return failed("You priced this booking yourself, so set the new fare yourself.");
  const next = applyBookingChange(bookingJourneyOf(booking), changes);
  const airport = airportFieldsForAddresses(next.pickupLabel, next.dropoffLabel, booking);
  const samePickup = next.pickupLabel === booking.pickupLabel;
  const sameDropoff = next.dropoffLabel === booking.dropoffLabel;
  const meetGreet = booking.outboundAirportAccessOption === "meet-greet" && !(booking.meetGreetUpgrades ?? []).length;
  const loyalty = Number(booking.returnOfferSavingGbp) > 0 && !booking.returnJourney && airport.isAirportTrip;
  try {
    const priced = await buildAuthoritativeSavedQuotePricing({
      journey: {
        pickupLabel: next.pickupLabel,
        dropoffLabel: next.dropoffLabel,
        pickupPlaceId: samePickup ? booking.pickupPlaceId : undefined,
        dropoffPlaceId: sameDropoff ? booking.dropoffPlaceId : undefined,
        airportCode: airport.airportCode || undefined,
        isAirportTrip: airport.isAirportTrip,
        isFromAirport: airport.isFromAirport,
        tripDate: next.tripDate,
        tripTime: next.tripTime,
        returnJourney: next.returnJourney,
        returnDate: next.returnDate || undefined,
        returnTime: next.returnTime || undefined,
        passengers: next.passengers,
        suitcases: next.suitcases,
        childSeats: next.childSeats,
        vehicle: booking.vehicle || VEHICLE_TYPES[0],
        tripLabel: booking.tripLabel || "Airport transfer",
        ...(booking.terminalAccessChoices ? { terminalAccessChoices: booking.terminalAccessChoices } : {}),
        ...(booking.outboundAirportAccessOption ? { outboundAirportAccessChoice: booking.outboundAirportAccessOption } : {}),
        ...(booking.returnAirportAccessOption ? { returnAirportAccessChoice: booking.returnAirportAccessOption } : {}),
        ...(meetGreet && airport.isFromAirport ? { optionalMeetGreetSelected: true } : {}),
      },
      googlePlacesApiKey: env.GOOGLE_PLACES_API_KEY,
      getAddressApiKey: env.GETADDRESS_API_KEY,
      pricing: await loadOwnerPricingOrDefault(env),
      env,
      ...(loyalty ? { loyaltyOfferDiscountRate: RETURN_OFFER_CONFIG.discountRate } : {}),
    });
    if (!priced.ok) {
      const why = String(priced.message || "This journey couldn’t be priced").replace(/\.?\s*$/, ".");
      return failed(`${why} They booked: ${booking.vehicle || "vehicle not recorded"}. If you can do it, set the fare yourself.`);
    }
    const recalculatedFare = round(priced.pricing.totalAmount);
    const settled = settleLowerFare(booking, previousFare, recalculatedFare);
    const note = [
      loyalty ? "Includes their 5% loyalty offer." : "",
      booking.promoCode ? `They paid with promo code ${booking.promoCode}; this price doesn’t include it.` : "",
      booking.personalQuoteCode ? "They booked at a price you agreed personally; this is the website price." : "",
      booking.smartJourney ? "They booked at a Smart Journey price; this is the normal website price." : "",
    ].filter(Boolean).join(" ");
    return {
      ok: true,
      previousFare,
      recalculatedFare,
      difference: round(recalculatedFare - previousFare),
      potentialRefund: round(Math.max(0, netAmountRetainedOf(booking) - recalculatedFare)),
      ...owed,
      ...(settled.balanceReduction > 0 ? { balanceReduction: settled.balanceReduction } : {}),
      ...(note ? { note } : {}),
      calculatedAt,
    };
  } catch (error) {
    console.error("[booking-change] pricing failed", error instanceof Error ? error.message : "");
    return failed("The new fare couldn’t be worked out just now.");
  }
}

/**
 * Anything else in the diary during the new journey. Reads the shared reservation ledger (every booking,
 * open payment page and personal commitment) and changes nothing. checked:false = it couldn't be read.
 */
export async function findBookingChangeConflicts(env: ChangeRequestEnv, booking: PaidBookingRecord, changes: BookingChangeFields): Promise<BookingChangeConflicts> {
  if (!changesTheJourney(changes)) return { checked: true, items: [] };
  if (!env.BOOKING_RESERVATIONS) return { checked: false, items: [] };
  try {
    const routeChanged = changes.pickupLabel !== undefined || changes.dropoffLabel !== undefined;
    const proposed = {
      ...booking,
      ...amendedBookingFields(booking, changes as Record<string, string | number>),
      ...(routeChanged ? { routeDurationMinutes: null, returnRouteDurationMinutes: null, journeyDuration: "" } : {}),
    };
    const claims = occupancyClaimsForBooking(proposed as never, { reference: booking.paymentReference });
    const { clashesDuring } = await import("./booking-reservations-wiring");
    const items: BookingChangeConflicts["items"] = [];
    for (const { leg, reservation: r } of await clashesDuring(env as never, claims, booking.paymentReference)) {
      let reference = r.paymentReference || r.requestReference || (r.stage === "held" ? "Someone is paying for this time" : "Diary entry");
      if (r.paymentReference && env.TRACKING_STORE) {
        reference = (await getPaidBookingRecord(env.TRACKING_STORE, r.paymentReference))?.customerReference || r.paymentReference;
      }
      items.push({ reference, from: new Date(r.startMs).toISOString(), to: new Date(r.endMs).toISOString(), leg });
    }
    return { checked: true, items: items.slice(0, 10) };
  } catch (error) {
    console.error("[booking-change] conflict check failed", error instanceof Error ? error.message : "");
    return { checked: false, items: [] };
  }
}

// ── Closing a request (withdrawn, rejected, declined, expired) ───────────────────────────────────────

/** Closes an unpaid extra-payment page. False = it has already been paid, so the change must go ahead. */
async function closeExtraPayment(env: ReadyEnv, request: BookingChangeRequest): Promise<boolean> {
  const booking = await getPaidBookingRecord(env.TRACKING_STORE, request.paymentReference);
  const pending = booking?.pendingAmendment?.amendmentId === request.id ? booking.pendingAmendment : null;
  // The request itself remembers its payment page, in case the booking record is a few seconds behind.
  for (const checkoutId of new Set([pending?.checkoutId, request.payment?.checkoutId])) {
    if (!checkoutId) continue;
    if ((await getPendingCheckout(env.TRACKING_STORE, checkoutId))?.finalizedAt) return false;
    if (isStripeCheckoutId(checkoutId)) {
      const session = await retrieveStripeCheckoutSession(checkoutId);
      if (session.status === "complete") return false;
      if (session.status === "open") await expireStripeCheckoutSession(checkoutId);
    }
  }
  if (booking && pending) {
    await updatePaidBookingFields(env.TRACKING_STORE, booking.paymentReference, { pendingAmendment: null }, { appendAudit: false });
    await import("./booking-reservations-wiring")
      .then(({ releaseAbandonedAmendment }) => releaseAbandonedAmendment(env as never, booking as never, { ...booking, ...pending.proposed } as never))
      .catch(() => undefined);
  }
  return true;
}

async function closeRequest(
  env: ReadyEnv,
  request: BookingChangeRequest,
  to: "withdrawn" | "rejected" | "declined" | "expired",
  audit: { by: "Customer" | "Owner" | "System"; action: string; detail?: string },
  patch: Partial<BookingChangeRequest> = {},
): Promise<{ ok: true; record: BookingChangeRequest } | { ok: false; error: string; record?: BookingChangeRequest }> {
  if (request.status === "awaiting_payment" && !(await closeExtraPayment(env, request))) {
    return { ok: false, error: "The extra payment has just been made, so this change is being confirmed.", record: request };
  }
  const moved = await bookingChangeStore(env).transition({ id: request.id, from: [request.status], version: request.version, to, patch, audit });
  return moved.ok ? { ok: true, record: moved.record } : { ok: false, error: MOVED_ON, record: moved.record };
}

/** Ends a request whose time has run out or whose booking was cancelled. The booking is not touched. */
async function closeIfOver(env: ReadyEnv, request: BookingChangeRequest, now = new Date()): Promise<BookingChangeRequest> {
  if (!isBookingChangeActive(request.status) || request.status === "applying") return request;
  const booking = await getPaidBookingRecord(env.TRACKING_STORE, request.paymentReference);
  const cancelled = booking && (booking.status === "cancelled" || booking.status === "refunded" || booking.operationalStatus === "cancelled");
  if (!cancelled && Date.parse(request.expiresAt) > now.getTime()) return request;
  const closed = await closeRequest(env, request, "expired", {
    by: "System",
    action: cancelled ? "Closed: the booking was cancelled" : request.status === "awaiting_payment" ? "Expired: the extra payment was not made" : "Expired: no answer in time",
  }).catch(() => null);
  return closed?.record ?? request;
}

/** Hourly: end requests that ran out of time, finish any left half-done, drop very old ones. */
export async function sweepBookingChanges(env: ChangeRequestEnv, now = new Date()): Promise<{ checked: number; closed: number; repaired: number }> {
  const result = { checked: 0, closed: 0, repaired: 0 };
  if (!ready(env)) return result;
  const store = bookingChangeStore(env);
  for (const request of await store.list(true, 500)) {
    result.checked++;
    if (request.status === "applying") {
      if (now.getTime() - Date.parse(request.updatedAt) < APPLYING_STALE_MS) continue;
      const booking = await getPaidBookingRecord(env.TRACKING_STORE, request.paymentReference);
      const done = booking?.amendmentHistory?.some((e) => e.amendmentId === request.id);
      // Paid changes are finished by the payment recovery job; an unpaid one goes back to the owner.
      if (!done && request.offer?.additionalPayment) continue;
      const moved = await store.transition({
        id: request.id,
        from: ["applying"],
        version: request.version,
        to: done ? "finalised" : "pending",
        audit: { by: "System", action: done ? "Confirmed (completed after an interruption)" : "Interrupted before the booking was changed: please approve again" },
      });
      if (moved.ok) result.repaired++;
      if (moved.ok && !done) await alertOwnerOfBookingChange(env, moved.record, "Change request needs approving again");
      continue;
    }
    if ((await closeIfOver(env, request, now)).status === "expired") result.closed++;
  }
  await store.purge();
  return result;
}

// ── Making an agreed change happen ───────────────────────────────────────────────────────────────────

type FinaliseResult =
  | { ok: true; record: BookingChangeRequest }
  | { ok: false; code: "conflict" | "changed" | "failed"; error: string; record?: BookingChangeRequest };

/**
 * The owner has agreed to `offer` (by approving, or by offering it and the customer accepting).
 * Nothing extra to pay: the booking is changed now. Otherwise the customer is asked to pay first.
 */
async function carryOutOffer(env: ReadyEnv, request: BookingChangeRequest, offer: BookingChangeOffer, by: "Owner" | "Customer", action: string): Promise<FinaliseResult> {
  const store = bookingChangeStore(env);
  const booking = await getPaidBookingRecord(env.TRACKING_STORE, request.paymentReference);
  if (!booking) return { ok: false, code: "failed", error: TRY_AGAIN };
  const closed = await bookingClosedReason(env.TRACKING_STORE, booking);
  if (closed) return { ok: false, code: "failed", error: closed };
  const proposed = proposedFields(bookingJourneyOf(booking), offer.changes);
  if (requestedTimeHasPassed(bookingJourneyOf(booking), offer.changes)) {
    return { ok: false, code: "failed", error: "The new time has already passed, so this change can’t be made. The original booking is unchanged." };
  }

  if (offer.additionalPayment > 0) {
    const { CHECKOUT_PAGE_MINUTES } = await import("./booking-reservations-wiring");
    if (Date.parse(offer.expiresAt) - Date.now() < (CHECKOUT_PAGE_MINUTES + 1) * 60_000) {
      return { ok: false, code: "failed", error: "There isn’t enough time before pickup for an online payment. The original booking is unchanged." };
    }
    const moved = await store.transition({
      id: request.id,
      from: [request.status],
      version: request.version,
      to: "awaiting_payment",
      patch: { offer, expiresAt: offer.expiresAt },
      audit: { by, action, detail: `${money(offer.additionalPayment)} extra to pay` },
    });
    if (!moved.ok) return { ok: false, code: "changed", error: MOVED_ON, record: moved.record };
    const withToken = await ensureManageBookingToken(env.TRACKING_STORE, booking);
    if (by === "Owner") await emailCustomerAboutChange(env, moved.record, "payment", withToken.manageBookingToken);
    return { ok: true, record: (await store.get(request.id)) ?? moved.record };
  }

  const wiring = await import("./booking-reservations-wiring");
  const routePatch = await routeFieldsAfterAddressChange(env, booking, { pickupLabel: offer.changes.pickupLabel, dropoffLabel: offer.changes.dropoffLabel });
  const next = { ...booking, ...routePatch, ...amendedBookingFields(booking, proposed) };
  const hold = await wiring.reserveAmendment(env as never, booking as never, next as never);
  if (!hold.ok && !offer.conflictAccepted) {
    return {
      ok: false,
      code: "conflict",
      error: hold.code === "time_taken" ? "Something else is already in the diary at the new time." : "The diary couldn’t be checked just now.",
    };
  }
  const started = await store.transition({
    id: request.id,
    from: [request.status],
    version: request.version,
    to: "applying",
    patch: { offer },
    audit: { by, action },
  });
  if (!started.ok) {
    if (hold.ok) await wiring.releaseAmendment(env as never, hold).catch(() => undefined);
    return { ok: false, code: "changed", error: MOVED_ON, record: started.record };
  }

  const previousFare = round(Number(booking.amount) || 0);
  const refundDue = offer.refundAuthorised > 0 ? refundDueToAlignWithJourneyFare(booking, offer.newFare) : 0;
  const override = offer.recalculatedFare !== null && Math.abs(offer.recalculatedFare - offer.newFare) >= 0.005;
  const committed = await commitBookingAmendment({
    env,
    booking,
    amendmentId: request.id,
    proposed,
    previousFare,
    newFare: offer.newFare,
    changedBy: "Owner",
    historyNote: by === "Owner" ? "Customer change request approved" : "Alternative accepted by the customer",
    fareNote: refundDue > 0
      ? buildLowerFareAmendmentFareNote({ newFare: offer.newFare, refundDue })
      : offer.balanceReduction
        ? `Your change request has been approved. The new fare is ${money(offer.newFare)}, and your remaining balance has gone down by ${money(offer.balanceReduction)}.`
        : "Your change request has been approved. There is nothing extra to pay.",
    acceptsCancellationTerms: request.acceptsCancellationTerms,
    idempotencyKey: `change:${request.paymentReference}:${request.id}`,
    ...(refundDue > 0
      ? {
          moneyFields: {
            originalAmount: booking.originalAmount ?? grossAmountCollectedOf(booking),
            refundDueAmount: refundDue,
            refundDueReason: `Approved change ${request.id}: fare ${money(previousFare)} → ${money(offer.newFare)}`,
            refundDueAt: new Date().toISOString(),
          },
        }
      : {}),
    ...(override ? { ownerOverride: { authoritativeFare: offer.recalculatedFare!, agreedFare: offer.newFare, difference: round(offer.recalculatedFare! - offer.newFare) } } : {}),
  }).catch((error) => ({ ok: false as const, error: error instanceof Error ? error.message : "failed" }));

  if (!committed.ok) {
    const saved = (await getPaidBookingRecord(env.TRACKING_STORE, request.paymentReference))?.amendmentHistory?.some((e) => e.amendmentId === request.id);
    if (!saved) {
      if (hold.ok) await wiring.releaseAmendment(env as never, hold).catch(() => undefined);
      await store.transition({ id: request.id, from: ["applying"], to: request.status, patch: { offer: request.offer }, audit: { by: "System", action: "Could not be confirmed; the booking was not changed", detail: committed.error.slice(0, 200) } });
      return { ok: false, code: "failed", error: TRY_AGAIN };
    }
  }
  const warnings = committed.ok ? [...committed.warnings, ...(committed.emailWarning ? [`Confirmation email: ${committed.emailWarning}`] : [])] : ["Saved, but some follow-up steps failed"];
  const done = await store.transition({
    id: request.id,
    from: ["applying"],
    to: "finalised",
    audit: {
      by: "System",
      action: refundDue > 0 ? `Booking updated; refund of ${money(refundDue)} authorised, to be sent from the booking` : "Booking updated and updated confirmation sent",
      ...(warnings.length ? { detail: warnings.join("; ").slice(0, 400) } : {}),
    },
  });
  return { ok: true, record: done.ok ? done.record : { ...started.record, status: "finalised" } };
}

// ── Customer side ────────────────────────────────────────────────────────────────────────────────────

/** What a customer may see about their own request. No diary, pricing working or history. */
export function publicBookingChange(request: BookingChangeRequest | null | undefined) {
  if (!request) return null;
  const offer = request.offer;
  const showOffer = offer && ["alternative_proposed", "awaiting_payment", "applying", "finalised"].includes(request.status);
  return {
    id: request.id,
    version: request.version,
    status: request.status,
    active: isBookingChangeActive(request.status),
    statusLabel: bookingChangeStatusLabel(request.status),
    message: bookingChangeCustomerMessage(request),
    expiresLabel: formatUkInstant(request.expiresAt),
    submittedAt: request.submittedAt,
    requested: bookingChangeDiffs(request.original, request.requested),
    ...(showOffer
      ? {
          offer: {
            changes: bookingChangeDiffs(request.original, offer.changes),
            newFareLabel: money(offer.newFare),
            additionalPayment: offer.additionalPayment,
            additionalPaymentLabel: money(offer.additionalPayment),
            refundLabel: offer.refundAuthorised > 0 ? money(offer.refundAuthorised) : null,
            balanceReductionLabel: offer.balanceReduction ? money(offer.balanceReduction) : null,
            note: offer.note ?? "",
            respondBy: formatUkInstant(offer.expiresAt),
          },
        }
      : {}),
  };
}

/** The newest request for a booking, ended first if its time has run out. Never throws. */
export async function latestBookingChange(env: ChangeRequestEnv, paymentReference: string): Promise<BookingChangeRequest | null> {
  if (!ready(env)) return null;
  try {
    const [latest] = await bookingChangeStore(env).forBooking(paymentReference);
    return latest ? await closeIfOver(env, latest) : null;
  } catch (error) {
    console.error("[booking-change] lookup failed", error instanceof Error ? error.message : "");
    return null;
  }
}

async function customerBooking(env: ReadyEnv, body: Record<string, unknown>): Promise<PaidBookingRecord | null> {
  const token = String(body.token ?? "").trim();
  if (token) return getPaidBookingRecordByManageToken(env.TRACKING_STORE, token);
  const reference = String(body.paymentReference ?? "").trim();
  const email = String(body.customerEmail ?? "").trim().toLowerCase();
  if (!reference || !email) return null;
  const record = await resolvePaidBookingForCustomerLookup(env.TRACKING_STORE, reference);
  return record && record.customerEmail.trim().toLowerCase() === email ? record : null;
}

const CUSTOMER_PATH = /^(?:\/api)?\/paid-bookings\/change-request(?:\/(withdraw|respond|pay))?$/;
export function isCustomerChangeRequestPath(pathname: string): boolean {
  return CUSTOMER_PATH.test(pathname);
}

export async function handleCustomerChangeRequest(request: Request, env: ChangeRequestEnv, origin: string | null): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);
  if (!ready(env)) return json({ error: "Change requests are not available right now. Please contact us on WhatsApp." }, 503, origin);
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return json({ error: "Invalid request." }, 400, origin);
  const action = CUSTOMER_PATH.exec(new URL(request.url).pathname)?.[1] ?? "submit";
  try {
    const booking = await customerBooking(env, body);
    if (!booking) return json({ error: NOT_FOUND }, 404, origin);
    if (action === "submit") return await submitChange(env, booking, body, origin);

    const current = await latestBookingChange(env, booking.paymentReference);
    if (!current || current.id !== String(body.id ?? "")) return json({ error: MOVED_ON, changeRequest: publicBookingChange(current) }, 409, origin);
    if (action === "withdraw") {
      if (!["pending", "alternative_proposed", "awaiting_payment"].includes(current.status)) {
        return json({ error: MOVED_ON, changeRequest: publicBookingChange(current) }, 409, origin);
      }
      const closed = await closeRequest(env, current, "withdrawn", { by: "Customer", action: "Request withdrawn" });
      if (!closed.ok) return json({ error: closed.error, changeRequest: publicBookingChange(closed.record) }, 409, origin);
      await alertOwnerOfBookingChange(env, closed.record, "Change request withdrawn");
      return json({ ok: true, changeRequest: publicBookingChange(closed.record) }, 200, origin);
    }
    if (action === "respond") return await answerAlternative(env, current, body, origin);
    return await payForChange(request, env, booking, current, origin);
  } catch (error) {
    console.error("[booking-change] customer action failed", action, error instanceof Error ? error.message : "");
    return json({ error: TRY_AGAIN }, 503, origin);
  }
}

async function submitChange(env: ReadyEnv, booking: PaidBookingRecord, body: Record<string, unknown>, origin: string | null): Promise<Response> {
  const closedReason = await bookingClosedReason(env.TRACKING_STORE, booking);
  if (closedReason) return json({ error: closedReason, reason: "booking_closed" }, 409, origin);
  const original = bookingJourneyOf(booking);
  const parsed = parseBookingChange(body.changes, original);
  if (!parsed.ok) return json({ error: parsed.error, reason: "invalid" }, 400, origin);
  // From 24 hours before pickup (the original one too, if the booking has been moved) only minor changes can
  // be asked for online. Everything still needs the owner's approval.
  if (onlyMinorChangesOnline(booking) && needsDirectContactLate(original, parsed.changes)) {
    return json({ error: WITHIN_24H_AMENDMENT_BODY, headline: WITHIN_24H_AMENDMENT_HEADLINE, reason: "within_24_hours", contactRequired: true }, 403, origin);
  }
  if (booking.pendingAmendment?.status === "awaiting_payment" && !booking.pendingAmendment.ownerApprovedAt && Date.parse(booking.pendingAmendment.expiresAt) > Date.now()) {
    return json({ error: "An earlier change to this booking is still waiting for payment. Please cancel it first.", reason: "active_exists" }, 409, origin);
  }
  const store = bookingChangeStore(env);
  const earlier = await store.forBooking(booking.paymentReference);
  const active = earlier[0] ? await closeIfOver(env, earlier[0]) : null;
  if (active && isBookingChangeActive(active.status)) {
    return json({ error: "You already have a change request open for this booking. Withdraw it first if you’d like to ask for something different.", reason: "active_exists", changeRequest: publicBookingChange(active) }, 409, origin);
  }
  if (earlier.filter((r) => Date.now() - Date.parse(r.submittedAt) < 86_400_000).length >= MAX_REQUESTS_PER_DAY) {
    return json({ error: "That’s a lot of changes for one day. Please message us on WhatsApp and we’ll sort it out together.", reason: "too_many" }, 429, origin);
  }

  const [pricing, conflicts, withToken] = await Promise.all([
    priceBookingChange(env, booking, parsed.changes),
    findBookingChangeConflicts(env, booking, parsed.changes),
    ensureManageBookingToken(env.TRACKING_STORE, booking),
  ]);
  const at = new Date().toISOString();
  const record: BookingChangeRequest = {
    id: generateBookingChangeId(),
    version: 1,
    status: "pending",
    paymentReference: booking.paymentReference,
    customerReference: booking.customerReference,
    customerName: booking.customerName,
    customerEmail: booking.customerEmail,
    customerMobile: booking.mobileNumber,
    original,
    requested: parsed.changes,
    pricing,
    conflicts,
    ...(movesThePickup(parsed.changes) && body.acceptsCancellationTerms === true ? { acceptsCancellationTerms: true } : {}),
    submittedAt: at,
    updatedAt: at,
    expiresAt: pendingChangeExpiry(original),
    audit: [{ at, by: "Customer", action: "Change requested", status: "pending", detail: bookingChangeDiffs(original, parsed.changes).map((d) => `${d.label}: ${d.oldValue} → ${d.newValue}`).join("; ").slice(0, 1000) }],
  };
  const saved = await store.submit(record);
  if (!saved.ok) {
    return json({ error: "You already have a change request open for this booking.", reason: "active_exists", changeRequest: publicBookingChange(saved.record) }, 409, origin);
  }
  await Promise.allSettled([
    alertOwnerOfBookingChange(env, saved.record, "New booking change request", conflicts.items.length ? "There is something else in your diary at the new time." : undefined),
    emailCustomerAboutChange(env, saved.record, "received", withToken.manageBookingToken),
  ]);
  return json({ ok: true, changeRequest: publicBookingChange((await store.get(record.id)) ?? saved.record) }, 200, origin);
}

async function answerAlternative(env: ReadyEnv, current: BookingChangeRequest, body: Record<string, unknown>, origin: string | null): Promise<Response> {
  if (current.status !== "alternative_proposed" || !current.offer || Number(body.version) !== current.version) {
    return json({ error: MOVED_ON, changeRequest: publicBookingChange(current) }, 409, origin);
  }
  if (body.accept !== true) {
    const closed = await closeRequest(env, current, "declined", { by: "Customer", action: "Alternative declined" });
    if (!closed.ok) return json({ error: closed.error, changeRequest: publicBookingChange(closed.record) }, 409, origin);
    await alertOwnerOfBookingChange(env, closed.record, "Alternative declined");
    return json({ ok: true, changeRequest: publicBookingChange(closed.record) }, 200, origin);
  }
  const result = await carryOutOffer(env, current, { ...current.offer, expiresAt: current.offer.expiresAt }, "Customer", "Alternative accepted");
  if (!result.ok) {
    if (result.code === "conflict") {
      // The time went while the customer was deciding: back to the owner, booking unchanged.
      const back = await bookingChangeStore(env).transition({ id: current.id, from: ["alternative_proposed"], version: current.version, to: "pending", patch: { expiresAt: pendingChangeExpiry(current.original) }, audit: { by: "System", action: "Customer accepted, but the time is no longer free" } });
      if (back.ok) await alertOwnerOfBookingChange(env, back.record, "Alternative accepted, but the time has gone");
      return json({ error: "Sorry, that time has just been taken. Your original booking is unchanged, and we’ll be in touch with another option.", changeRequest: publicBookingChange(back.record) }, 409, origin);
    }
    return json({ error: result.error, changeRequest: publicBookingChange(result.record ?? current) }, 409, origin);
  }
  await alertOwnerOfBookingChange(env, result.record, result.record.status === "awaiting_payment" ? "Alternative accepted, waiting for payment" : "Alternative accepted and confirmed");
  return json({ ok: true, changeRequest: publicBookingChange(result.record) }, 200, origin);
}

/** Opens the secure page for the extra amount. The amount comes from the approved offer, never the browser. */
async function payForChange(request: Request, env: ReadyEnv, booking: PaidBookingRecord, current: BookingChangeRequest, origin: string | null): Promise<Response> {
  const offer = current.offer;
  if (current.status !== "awaiting_payment" || !offer || !(offer.additionalPayment > 0)) {
    return json({ error: MOVED_ON, changeRequest: publicBookingChange(current) }, 409, origin);
  }
  if (booking.isAmendmentTestFixture) return json({ error: "Test bookings can’t open a real payment page." }, 422, origin);
  const closed = await bookingClosedReason(env.TRACKING_STORE, booking);
  if (closed) return json({ error: closed }, 409, origin);
  if (requestedTimeHasPassed(bookingJourneyOf(booking), offer.changes)) {
    return json({ error: "The new time has already passed, so this change can’t be made. Your original booking is unchanged.", changeRequest: publicBookingChange(current) }, 409, origin);
  }
  const wiring = await import("./booking-reservations-wiring");
  // A page must close before the offer does, so nobody can pay for a change that has ended.
  const minutesLeft = Math.floor((Date.parse(offer.expiresAt) - Date.now()) / 60_000);
  if (minutesLeft < wiring.CHECKOUT_PAGE_MINUTES + 1) {
    return json({ error: "There isn’t enough time left to pay online for this change. Please message us on WhatsApp and we’ll help.", changeRequest: publicBookingChange(current) }, 409, origin);
  }
  const proposed = proposedFields(bookingJourneyOf(booking), offer.changes);
  const kept = booking.pendingAmendment?.amendmentId === current.id && booking.pendingAmendment.status === "awaiting_payment" ? booking.pendingAmendment : null;
  const pending = kept ?? buildHigherFarePendingAmendment({
    paymentReference: booking.paymentReference,
    amendmentId: current.id,
    previousFare: round(offer.newFare - offer.additionalPayment),
    newFare: offer.newFare,
    proposed,
    createdBy: "Owner",
    ownerApprovedAt: offer.agreedAt,
    acceptsCancellationTerms: current.acceptsCancellationTerms,
    expiresAt: offer.expiresAt,
  });
  // The new time is checked and held before the customer is asked to pay.
  const routePatch = await routeFieldsAfterAddressChange(env, booking, { pickupLabel: offer.changes.pickupLabel, dropoffLabel: offer.changes.dropoffLabel });
  const hold = await wiring.reserveAmendment(env as never, booking as never, { ...booking, ...routePatch, ...amendedBookingFields(booking, proposed) } as never);
  if (!hold.ok && !offer.conflictAccepted) {
    await alertOwnerOfBookingChange(env, current, "Customer couldn’t pay: the new time is not free");
    return json({ error: hold.message, changeRequest: publicBookingChange(current) }, 409, origin);
  }
  const withPending = await updatePaidBookingFields(env.TRACKING_STORE, booking.paymentReference, { pendingAmendment: pending }, { appendAudit: false });
  const site = (request.headers.get("Origin") || env.SITE_ORIGIN || "https://www.myairporttaxini.co.uk").replace(/\/$/, "");
  const topUp = await createOrReuseAmendmentTopUpCheckout({
    env,
    booking: withPending ?? { ...booking, pendingAmendment: pending },
    pending,
    redirectUrl: `${site}/manage-booking/?amendment=return&ref=${encodeURIComponent(booking.paymentReference)}`,
    returnUrl: `${new URL(request.url).origin}/payments/webhook`,
    pageMinutes: wiring.CHECKOUT_PAGE_MINUTES,
  });
  if (!topUp.ok) {
    if (hold.ok) await wiring.releaseAmendment(env as never, hold).catch(() => undefined);
    return json({ error: topUp.message }, 502, origin);
  }
  if (!topUp.reused) {
    await bookingChangeStore(env).transition({ id: current.id, from: ["awaiting_payment"], patch: { payment: { checkoutId: topUp.checkoutId, amount: topUp.amount } }, audit: { by: "Customer", action: `Opened the secure payment page for ${money(topUp.amount)}` } });
  }
  return json({ ok: true, paymentUrl: topUp.paymentUrl, amountLabel: money(topUp.amount) }, 200, origin);
}

// ── Owner side ───────────────────────────────────────────────────────────────────────────────────────

const OWNER_PATH = /^(?:\/api)?\/owner\/change-requests(?:\/(preview|approve|reject|propose))?$/;
export function isOwnerChangeRequestPath(pathname: string): boolean {
  return OWNER_PATH.test(pathname);
}

function whatsAppContactUrl(request: BookingChangeRequest): string | null {
  const to = whatsAppRecipient(request.customerMobile);
  if (!to) return null;
  const first = request.customerName.trim().split(/\s+/)[0] || "there";
  const ref = request.customerReference || request.paymentReference;
  return `https://wa.me/${to}?text=${encodeURIComponent(`Hi ${first}, it’s My Airport Taxi NI about your request to change booking ${ref}.`)}`;
}

/** Everything the owner's card shows. */
export function ownerBookingChange(request: BookingChangeRequest, current?: PaidBookingRecord | null) {
  const drifted = current
    ? bookingChangeDiffs(request.original, Object.fromEntries(Object.entries(bookingJourneyOf(current)).filter(([k]) => k !== "vehicle" && k !== "notes")) as BookingChangeFields)
    : [];
  return {
    ...request,
    statusLabel: bookingChangeStatusLabel(request.status),
    active: isBookingChangeActive(request.status),
    requestedDiffs: bookingChangeDiffs(request.original, request.requested),
    offerDiffs: request.offer ? bookingChangeDiffs(request.original, request.offer.changes) : [],
    pickupWhen: formatUkDateTime(request.original.tripDate, request.original.tripTime, { withZoneLabel: false }),
    returnWhen: request.original.returnJourney && request.original.returnDate ? formatUkDateTime(request.original.returnDate, request.original.returnTime, { withZoneLabel: false }) : "",
    /** The booking was edited after the customer asked: their change would go on top of these details. */
    bookingChangedSince: request.status === "finalised" ? [] : drifted,
    cancellation: current ? cancellationStanding(current) : null,
    currentJourney: current ? bookingJourneyOf(current) : request.original,
    whatsAppUrl: whatsAppContactUrl(request),
  };
}

type FareChoice = { mode?: string; amount?: unknown };

/** The fare the owner chose. The browser sends a choice; every amount is checked or worked out here. */
export function resolveOwnerFare(
  pricing: BookingChangePricing,
  choice: FareChoice | undefined,
  refundAuthorised: boolean,
  booking: Parameters<typeof settleLowerFare>[0],
): { ok: true; newFare: number; additionalPayment: number; refundAuthorised: number; balanceReduction: number } | { ok: false; error: string; code: string } {
  const previous = pricing.previousFare;
  let newFare: number;
  if (choice?.mode === "keep") newFare = previous;
  else if (choice?.mode === "custom") {
    newFare = round(Number(choice.amount));
    if (!Number.isFinite(newFare) || newFare < 1 || newFare > 5000) return { ok: false, code: "invalid_fare", error: "Enter a fare between £1 and £5,000." };
  } else {
    if (!pricing.ok) return { ok: false, code: "price_needed", error: pricing.message || "This journey couldn’t be priced. Keep the agreed fare or enter one." };
    newFare = pricing.recalculatedFare;
  }
  const settled = settleLowerFare(booking, previous, newFare);
  if (newFare < previous - 0.004 && !refundAuthorised) {
    return { ok: false, code: "refund_not_authorised", error: `The new fare is ${money(previous - newFare)} less. Authorise ${settled.refund > 0 ? "the refund" : "the lower balance"}, or keep the agreed fare.` };
  }
  const extra = round(newFare - previous);
  // Stripe can't take less than 30p, so a tiny difference is never charged.
  if (extra > 0 && extra < 0.3) return { ok: true, newFare: previous, additionalPayment: 0, refundAuthorised: 0, balanceReduction: 0 };
  return { ok: true, newFare, additionalPayment: Math.max(0, extra), refundAuthorised: settled.refund, balanceReduction: settled.balanceReduction };
}

export async function handleOwnerChangeRequests(request: Request, env: ChangeRequestEnv, origin: string | null): Promise<Response> {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (!ownerAuthorized(request, env)) return json({ error: "Unauthorized" }, 401, origin);
  if (!ready(env)) return json({ error: "Change requests are not set up on this server." }, 503, origin);
  const url = new URL(request.url);
  const action = OWNER_PATH.exec(url.pathname)?.[1] ?? "list";
  const store = bookingChangeStore(env);
  try {
    if (action === "list") {
      if (request.method !== "GET") return json({ error: "Method not allowed" }, 405, origin);
      const all = await store.list(false, 60);
      const records: BookingChangeRequest[] = [];
      for (const r of all) records.push(await closeIfOver(env, r));
      const requests = await Promise.all(records.map(async (r) => ownerBookingChange(r, isBookingChangeActive(r.status) ? await getPaidBookingRecord(env.TRACKING_STORE, r.paymentReference) : null)));
      return json({ ok: true, requests, waiting: records.filter((r) => r.status === "pending").length }, 200, origin);
    }
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, origin);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const found = body ? await store.get(String(body.id ?? "")) : null;
    if (!body || !found) return json({ error: "Change request not found." }, 404, origin);
    const current = await closeIfOver(env, found);
    const booking = await getPaidBookingRecord(env.TRACKING_STORE, current.paymentReference);
    const reply = (record: BookingChangeRequest, extra: Record<string, unknown> = {}, status = 200) =>
      json({ ok: status < 400, ...extra, request: ownerBookingChange(record, booking) }, status, origin);
    if (!booking) return json({ error: "The booking for this request can’t be found." }, 404, origin);

    // The journey being agreed: the customer's own request, or the owner's alternative.
    let changes = current.requested;
    if (action === "propose" || (action === "preview" && body.changes !== undefined)) {
      const parsed = parseBookingChange(body.changes, bookingJourneyOf(booking));
      if (!parsed.ok) return json({ error: parsed.error, code: "invalid" }, 400, origin);
      changes = parsed.changes;
    }
    if (action === "preview") {
      const [pricing, conflicts] = await Promise.all([priceBookingChange(env, booking, changes), findBookingChangeConflicts(env, booking, changes)]);
      return json({ ok: true, pricing, conflicts, diffs: bookingChangeDiffs(bookingJourneyOf(booking), changes) }, 200, origin);
    }
    if (Number(body.version) !== current.version) return reply(current, { error: MOVED_ON, code: "changed" }, 409);

    if (action === "reject") {
      if (!["pending", "alternative_proposed", "awaiting_payment"].includes(current.status)) return reply(current, { error: MOVED_ON, code: "changed" }, 409);
      const reason = String(body.reason ?? "").replace(/\s+/g, " ").trim().slice(0, 400);
      const closed = await closeRequest(env, current, "rejected", { by: "Owner", action: "Request rejected", ...(reason ? { detail: reason } : {}) }, { rejectionReason: reason || undefined });
      if (!closed.ok) return reply(closed.record ?? current, { error: closed.error, code: "changed" }, 409);
      const withToken = await ensureManageBookingToken(env.TRACKING_STORE, booking);
      const emailed = await emailCustomerAboutChange(env, closed.record, "rejected", withToken.manageBookingToken);
      return reply((await store.get(current.id)) ?? closed.record, { customerEmailSent: emailed });
    }

    if (!["pending", "alternative_proposed"].includes(current.status)) return reply(current, { error: MOVED_ON, code: "changed" }, 409);
    const closedReason = await bookingClosedReason(env.TRACKING_STORE, booking);
    if (closedReason) return reply(current, { error: closedReason, code: "booking_closed" }, 409);
    const [pricing, conflicts] = await Promise.all([priceBookingChange(env, booking, changes), findBookingChangeConflicts(env, booking, changes)]);
    // Prices can move between looking and tapping: the owner always agrees to the figure he saw.
    const seen = body.seenFare === null || body.seenFare === undefined ? null : Number(body.seenFare);
    if (pricing.ok && seen !== null && Math.abs(seen - pricing.recalculatedFare) >= 0.005) {
      return reply(current, { error: `The recalculated fare is now ${money(pricing.recalculatedFare)}. Please check it and try again.`, code: "fare_changed", pricing, conflicts }, 409);
    }
    const conflictAccepted = body.acceptConflict === true;
    if ((conflicts.items.length || !conflicts.checked) && !conflictAccepted) {
      return reply(current, { error: conflicts.items.length ? "Something else is already in your diary at the new time." : "Your diary couldn’t be checked just now.", code: "conflict", pricing, conflicts }, 409);
    }
    const fare = resolveOwnerFare(pricing, body.fare as FareChoice | undefined, body.authoriseRefund === true, booking);
    if (!fare.ok) return reply(current, { error: fare.error, code: fare.code, pricing, conflicts }, 409);
    const note = String(body.note ?? "").trim().slice(0, 600);
    const agreedAt = new Date().toISOString();
    const offer: BookingChangeOffer = {
      changes,
      newFare: fare.newFare,
      additionalPayment: fare.additionalPayment,
      refundAuthorised: fare.refundAuthorised,
      ...(fare.balanceReduction > 0 ? { balanceReduction: fare.balanceReduction } : {}),
      conflictAccepted,
      recalculatedFare: pricing.ok ? pricing.recalculatedFare : null,
      ...(note ? { note } : {}),
      agreedAt,
      expiresAt: changeOfferExpiry(bookingJourneyOf(booking)),
    };

    if (action === "propose") {
      const moved = await store.transition({
        id: current.id,
        from: [current.status],
        version: current.version,
        to: "alternative_proposed",
        patch: { offer, pricing, conflicts, expiresAt: offer.expiresAt },
        audit: { by: "Owner", action: "Alternative offered", detail: `${bookingChangeDiffs(bookingJourneyOf(booking), changes).map((d) => `${d.label}: ${d.newValue}`).join("; ")}; fare ${money(offer.newFare)}`.slice(0, 1000) },
      });
      if (!moved.ok) return reply(moved.record ?? current, { error: MOVED_ON, code: "changed" }, 409);
      const withToken = await ensureManageBookingToken(env.TRACKING_STORE, booking);
      const emailed = await emailCustomerAboutChange(env, moved.record, "alternative", withToken.manageBookingToken);
      return reply((await store.get(current.id)) ?? moved.record, { customerEmailSent: emailed });
    }

    const result = await carryOutOffer(env, { ...current, pricing, conflicts }, offer, "Owner", `Request approved at ${money(offer.newFare)}${conflictAccepted && conflicts.items.length ? " (diary clash accepted)" : ""}`);
    if (!result.ok) return reply(result.record ?? current, { error: result.error, code: result.code, pricing, conflicts }, 409);
    return reply(result.record);
  } catch (error) {
    console.error("[booking-change] owner action failed", action, error instanceof Error ? error.message : "");
    return json({ error: "That didn’t go through. Refresh to see where the request stands before trying again." }, 503, origin);
  }
}
