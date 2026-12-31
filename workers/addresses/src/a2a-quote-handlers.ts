import { reservationsMode } from "./booking-reservations-wiring";
import { approvalBegin, approvalFinish, approvalProgress, approvalUnresolved, type ApprovalProgress } from "./quote-lead-coordinator";
import { cardPaymentsConfigured, createHostedCheckout } from "./payment-provider";
import { configureStripe, expireStripeCheckoutSession, getStripeCheckoutAsSumUp, isStripeCheckoutId } from "../shared/stripe-payments";
import { businessClassPassengerLimitError } from "../shared/business-class-capacity";
/**
 * Address-to-Address personalised quotes: create / list / approve / pay.
 * Owner chooses Quote Price (£) and validity in any whole minutes (1, 10, 60, …).
 */

import type { PaidBookingDetails } from "../shared/booking-notifications";
import { approvedQuoteFlightBlockers } from "../shared/approved-quote-flights";
import {
  A2A_QUOTE_EXPIRED_CUSTOMER_MESSAGE,
  A2A_QUOTE_VALIDITY_DEFAULT_MINUTES,
  a2aBookingFingerprint,
  a2aQuoteStatusLabel,
  computeA2aQuoteExpiresAtIso,
  formatA2aQuoteValidityLabel,
  isA2aCounterOffer,
  isA2aQuotePayable,
  isIdenticalOpenA2aApproval,
  listA2aJourneyChanges,
  normalizeA2aQuotedPriceGbp,
  normalizeA2aQuoteValidityMinutes,
  resolveA2aOriginalBooking,
  type A2aQuoteRequestRecord,
} from "../shared/a2a-personalised-quote";
import { buildA2aQuotePaymentLinkEmail } from "../shared/a2a-quote-payment-email";
import { normaliseJourneyAddressLabel } from "../shared/journey-address-label";
import { isValidCustomerEmail } from "../shared/short-notice-payment-email";
import {
  createSumUpHostedCheckout,
  type SumUpCheckoutResult,
} from "../shared/sumup-checkout";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import {
  generateA2aPaymentToken,
  generateA2aQuoteReference,
  getA2aQuoteByReference,
  getA2aQuoteByToken,
  listA2aQuoteHistory,
  listOpenA2aQuoteRequests,
  saveA2aQuoteRequest,
} from "./a2a-quote-store";
import {
  savePendingCheckout,
  pendingCheckoutStoreConfigured,
} from "./pending-checkout-store";
import { resolveWorkerTripRouteMetrics } from "./resolve-route-metrics";
import { getBookingJob, saveBookingJob } from "./booking-job-store";
import { trySendOwnerOperationalEmail, trySendResendOnlyCustomerEmail, type WorkerEmailEnv } from "./worker-email";
import { BUSINESS_MAILBOX } from "../shared/business-email";
import {
  formatJourneyDistance,
  formatJourneyDuration,
} from "../../../src/lib/trip-route";
import { routeToEmailCentre, sendCentralEmail, type EmailCentreEnv } from "./email-centre";
import { buildPersonalQuoteBrandedEmail, PERSONAL_QUOTE_EMAIL_TYPE } from "../shared/payment-link-emails-branded";

export type A2aQuoteEnv = DriverAuthEnv &
  WorkerEmailEnv & {
    TRACKING_STORE: KVNamespace;
    SUMUP_API_KEY?: string;
    SUMUP_MERCHANT_CODE?: string;
    PAYMENT_PROVIDER?: string;
    STRIPE_SECRET_KEY?: string;
    STRIPE_TEST_EMAILS?: string;
    PUBLIC_SITE_ORIGIN?: string;
    GOOGLE_PLACES_API_KEY?: string;
    /** Atomic approval claim (one approval at a time per quote request). */
    QUOTE_LEAD_COORDINATOR?: DurableObjectNamespace;
  };

function formatAmountLabel(amount: number): string {
  return `£${amount.toFixed(2)}`;
}

function siteOriginFrom(env: A2aQuoteEnv, request?: Request): string {
  const fromEnv = env.PUBLIC_SITE_ORIGIN?.trim();
  if (fromEnv) return fromEnv.replace(/\/$/, "");
  const origin = request?.headers.get("Origin")?.trim();
  if (origin) return origin.replace(/\/$/, "");
  return "https://www.myairporttaxini.co.uk";
}

export function buildA2aQuotePayUrl(siteOrigin: string, paymentToken: string): string {
  const base = siteOrigin.replace(/\/$/, "");
  return `${base}/pay/a2a-quote/?token=${encodeURIComponent(paymentToken)}`;
}

function toOwnerSummary(record: A2aQuoteRequestRecord) {
  const original = resolveA2aOriginalBooking(record);
  const changes = listA2aJourneyChanges(original, record.booking, normaliseJourneyAddressLabel);
  const counterOffer = changes.length > 0;
  return {
    reference: record.reference,
    status: record.status,
    statusLabel: a2aQuoteStatusLabel(record.status),
    customerName: record.booking.customerName,
    customerEmail: record.booking.customerEmail,
    customerMobile: record.booking.mobileNumber,
    pickupLabel: normaliseJourneyAddressLabel(record.booking.pickupLabel),
    dropoffLabel: normaliseJourneyAddressLabel(record.booking.dropoffLabel),
    tripDate: record.booking.tripDate,
    tripTime: record.booking.tripTime,
    returnJourney: record.booking.returnJourney,
    returnDate: record.booking.returnDate,
    returnTime: record.booking.returnTime,
    passengers: record.booking.passengers,
    suitcases: record.booking.suitcases,
    vehicle: record.booking.vehicle,
    journeyDistance: record.booking.journeyDistance ?? null,
    journeyDuration: record.booking.journeyDuration ?? null,
    tripLabel: record.booking.tripLabel,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    quotedPrice: record.quotedPrice ?? null,
    quotedPriceLabel:
      typeof record.quotedPrice === "number" ? formatAmountLabel(record.quotedPrice) : null,
    quoteApprovedAt: record.quoteApprovedAt ?? null,
    quoteValidityMinutes: record.quoteValidityMinutes ?? null,
    quoteValidityLabel:
      typeof record.quoteValidityMinutes === "number"
        ? formatA2aQuoteValidityLabel(record.quoteValidityMinutes)
        : null,
    quoteExpiresAt: record.quoteExpiresAt ?? null,
    paymentUrl: record.paymentUrl ?? null,
    paymentReference: record.paymentReference ?? null,
    paidAt: record.paidAt ?? null,
    paymentLinkEmailSentAt: record.paymentLinkEmailSentAt ?? null,
    payable: isA2aQuotePayable(record),
    isCounterOffer: counterOffer,
    journeyChanges: changes,
    originalPickupLabel: normaliseJourneyAddressLabel(original.pickupLabel),
    originalDropoffLabel: normaliseJourneyAddressLabel(original.dropoffLabel),
    originalTripDate: original.tripDate,
    originalTripTime: original.tripTime,
    originalReturnDate: original.returnDate || "",
    originalReturnTime: original.returnTime || "",
    originalPassengers: original.passengers,
    originalSuitcases: original.suitcases,
  };
}

export function publicA2aQuoteSummary(record: A2aQuoteRequestRecord) {
  const expired =
    record.status === "EXPIRED" ||
    (record.quoteExpiresAt != null &&
      !Number.isNaN(new Date(record.quoteExpiresAt).getTime()) &&
      new Date(record.quoteExpiresAt).getTime() <= Date.now() &&
      record.status === "QUOTE_APPROVED_AWAITING_PAYMENT");

  const original = resolveA2aOriginalBooking(record);
  const changes = listA2aJourneyChanges(original, record.booking, normaliseJourneyAddressLabel);
  const counterOffer =
    Boolean(record.isCounterOffer) ||
    (record.status === "QUOTE_APPROVED_AWAITING_PAYMENT" && changes.length > 0);

  return {
    reference: record.reference,
    status: expired ? "EXPIRED" : record.status,
    statusLabel: a2aQuoteStatusLabel(expired ? "EXPIRED" : record.status),
    amount: record.quotedPrice ?? null,
    amountLabel:
      typeof record.quotedPrice === "number" ? formatAmountLabel(record.quotedPrice) : null,
    customerName: record.booking.customerName,
    pickupLabel: normaliseJourneyAddressLabel(record.booking.pickupLabel),
    dropoffLabel: normaliseJourneyAddressLabel(record.booking.dropoffLabel),
    tripDate: record.booking.tripDate,
    tripTime: record.booking.tripTime,
    returnJourney: record.booking.returnJourney,
    returnDate: record.booking.returnDate || "",
    returnTime: record.booking.returnTime || "",
    passengers: record.booking.passengers,
    suitcases: record.booking.suitcases,
    vehicle: record.booking.vehicle,
    flightNumber: record.booking.flightNumber || "",
    returnFlightNumber: record.booking.returnFlightNumber || "",
    quoteExpiresAt: record.quoteExpiresAt ?? null,
    quoteValidityMinutes: record.quoteValidityMinutes ?? null,
    quoteValidityLabel:
      typeof record.quoteValidityMinutes === "number"
        ? formatA2aQuoteValidityLabel(record.quoteValidityMinutes)
        : null,
    paymentUrl: approvedQuoteFlightBlockers(record.booking).length > 0 ? null : record.paymentUrl ?? null,
    payable: !expired && isA2aQuotePayable(record),
    expired,
    expiredMessage: expired ? A2A_QUOTE_EXPIRED_CUSTOMER_MESSAGE : null,
    isCounterOffer: counterOffer,
    journeyChanges: changes,
    originalPickupLabel: normaliseJourneyAddressLabel(original.pickupLabel),
    originalDropoffLabel: normaliseJourneyAddressLabel(original.dropoffLabel),
    originalTripDate: original.tripDate,
    originalTripTime: original.tripTime,
    originalReturnJourney: Boolean(original.returnJourney),
    originalReturnDate: original.returnDate || "",
    originalReturnTime: original.returnTime || "",
    originalPassengers: original.passengers,
    originalSuitcases: original.suitcases,
  };
}

async function maybeExpireRecord(
  store: KVNamespace,
  record: A2aQuoteRequestRecord,
  now = new Date(),
): Promise<A2aQuoteRequestRecord> {
  if (record.status !== "QUOTE_APPROVED_AWAITING_PAYMENT") return record;
  if (!record.quoteExpiresAt) return record;
  const expires = new Date(record.quoteExpiresAt);
  if (Number.isNaN(expires.getTime()) || expires.getTime() > now.getTime()) return record;
  if (record.paymentReference || record.paidAt) return record;
  const expired: A2aQuoteRequestRecord = {
    ...record,
    status: "EXPIRED",
    expiredAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
  await saveA2aQuoteRequest(store, expired);
  return expired;
}

export async function createA2aQuoteRequest(options: {
  store: KVNamespace;
  booking: PaidBookingDetails;
  now?: Date;
}): Promise<A2aQuoteRequestRecord> {
  const now = options.now ?? new Date();
  const createdAt = now.toISOString();
  const record: A2aQuoteRequestRecord = {
    reference: generateA2aQuoteReference(now),
    paymentToken: generateA2aPaymentToken(),
    status: "AWAITING_QUOTE",
    booking: options.booking,
    originalBooking: { ...options.booking },
    createdAt,
    updatedAt: createdAt,
  };
  await saveA2aQuoteRequest(options.store, record);
  return record;
}

export async function handleCreateA2aQuoteRequest(
  env: A2aQuoteEnv,
  body: Record<string, unknown>,
): Promise<{ ok: true; reference: string; status: string } | { error: string; status: number }> {
  const booking = body.booking as PaidBookingDetails | undefined;
  if (!booking?.customerName?.trim() || !booking.pickupLabel?.trim() || !booking.dropoffLabel?.trim()) {
    return { error: "Journey details are required.", status: 400 };
  }
  if (!booking.customerEmail?.trim() || !isValidCustomerEmail(booking.customerEmail)) {
    return { error: "A valid customer email is required for a personalised quote.", status: 400 };
  }
  if (!booking.tripDate?.trim() || !booking.tripTime?.trim()) {
    return { error: "Pickup date and time are required.", status: 400 };
  }

  const capacityError = businessClassPassengerLimitError(booking.vehicle, booking.passengers);
  if (capacityError) return { error: capacityError, status: 400 };

  const record = await createA2aQuoteRequest({
    store: env.TRACKING_STORE,
    booking: {
      customerName: booking.customerName.trim(),
      customerEmail: booking.customerEmail.trim(),
      mobileNumber: String(booking.mobileNumber ?? "").trim(),
      tripLabel: String(booking.tripLabel ?? "Address to Address").trim() || "Address to Address",
      pickupLabel: normaliseJourneyAddressLabel(booking.pickupLabel),
      dropoffLabel: normaliseJourneyAddressLabel(booking.dropoffLabel),
      returnJourney: Boolean(booking.returnJourney),
      tripDate: booking.tripDate.trim(),
      tripTime: booking.tripTime.trim(),
      returnDate: String(booking.returnDate ?? "").trim(),
      returnTime: String(booking.returnTime ?? "").trim(),
      flightNumber: String(booking.flightNumber ?? "").trim(),
      passengers: Number(booking.passengers) || 1,
      suitcases: Number(booking.suitcases) || 0,
      vehicle: String(booking.vehicle ?? "").trim() || "Saloon",
      isAirportTrip: Boolean(booking.isAirportTrip),
      ...(booking.airportCode ? { airportCode: booking.airportCode } : {}),
      ...(typeof booking.isFromAirport === "boolean" ? { isFromAirport: booking.isFromAirport } : {}),
      ...(booking.suitcasesExact === false ? { suitcasesExact: false } : {}),
      ...(booking.childSeats ? { childSeats: Math.max(0, Math.min(2, Math.floor(Number(booking.childSeats)))) } : {}),
      ...(booking.childSeatNotes ? { childSeatNotes: String(booking.childSeatNotes) } : {}),
      ...(booking.dublinArrivalTerminal === "T1" || booking.dublinArrivalTerminal === "T2"
        ? { dublinArrivalTerminal: booking.dublinArrivalTerminal } : {}),
      ...(booking.returnFlightNumber ? { returnFlightNumber: booking.returnFlightNumber } : {}),
      ...(booking.journeyDistance ? { journeyDistance: String(booking.journeyDistance) } : {}),
      ...(booking.journeyDuration ? { journeyDuration: String(booking.journeyDuration) } : {}),
      ...(booking.termsAcceptedAt ? { termsAcceptedAt: String(booking.termsAcceptedAt) } : {}),
      ...(booking.termsVersion ? { termsVersion: String(booking.termsVersion) } : {}),
      ...(booking.cancellationPolicyVersion
        ? { cancellationPolicyVersion: String(booking.cancellationPolicyVersion) }
        : {}),
      ...(booking.marketingOptIn ? { marketingOptIn: true } : {}),
      ...(booking.marketingOptInAt ? { marketingOptInAt: String(booking.marketingOptInAt) } : {}),
      ...(booking.marketingConsentVersion
        ? { marketingConsentVersion: String(booking.marketingConsentVersion) }
        : {}),
    },
  });

  return { ok: true, reference: record.reference, status: record.status };
}

export async function handleOwnerListA2aQuotes(
  request: Request,
  env: A2aQuoteEnv,
): Promise<
  | {
      ok: true;
      quotes: ReturnType<typeof toOwnerSummary>[];
      awaitingCount: number;
    }
  | { error: string; status: number }
> {
  if (!ownerAuthorized(request, env)) {
    return { error: "Unauthorized", status: 401 };
  }
  const url = new URL(request.url);
  const filter = String(url.searchParams.get("filter") ?? "awaiting").trim().toLowerCase();
  const includeHistory =
    filter === "all" ||
    filter === "history" ||
    filter === "paid" ||
    filter === "expired" ||
    filter === "cancelled" ||
    filter === "approved" ||
    filter === "awaiting-payment";

  const baseRecords = includeHistory
    ? await listA2aQuoteHistory(env.TRACKING_STORE)
    : await listOpenA2aQuoteRequests(env.TRACKING_STORE);

  const refreshed: A2aQuoteRequestRecord[] = [];
  for (const record of baseRecords) {
    refreshed.push(await maybeExpireRecord(env.TRACKING_STORE, record));
  }

  // Count only open AWAITING_QUOTE rows for the queue header (never history noise).
  const openForCount =
    includeHistory ? await listOpenA2aQuoteRequests(env.TRACKING_STORE) : refreshed;
  const awaitingCount = openForCount.filter((r) => r.status === "AWAITING_QUOTE").length;

  const filtered = refreshed.filter((r) => {
    switch (filter) {
      case "awaiting":
        return r.status === "AWAITING_QUOTE";
      case "approved":
      case "awaiting-payment":
        return r.status === "QUOTE_APPROVED_AWAITING_PAYMENT";
      case "paid":
      case "confirmed":
        return r.status === "CONFIRMED";
      case "expired":
        return r.status === "EXPIRED" || r.status === "CANCELLED";
      case "cancelled":
        return r.status === "CANCELLED";
      case "history":
        return r.status !== "AWAITING_QUOTE";
      case "all":
        return true;
      default:
        return r.status === "AWAITING_QUOTE";
    }
  });

  return {
    ok: true,
    awaitingCount,
    quotes: filtered.map(toOwnerSummary),
  };
}

export async function handlePublicA2aQuote(
  env: A2aQuoteEnv,
  token: string,
): Promise<
  | { ok: true; quote: ReturnType<typeof publicA2aQuoteSummary> }
  | { error: string; status: number }
> {
  const existing = await getA2aQuoteByToken(env.TRACKING_STORE, token);
  if (!existing) {
    return { error: "This quote link is invalid or no longer available.", status: 404 };
  }
  const record = await maybeExpireRecord(env.TRACKING_STORE, existing);
  return { ok: true, quote: publicA2aQuoteSummary(record) };
}


export async function sendA2aPaymentEmail(
  env: A2aQuoteEnv,
  record: A2aQuoteRequestRecord,
  payUrl: string,
  opts: { resend?: boolean; approvalKey?: string } = {},
): Promise<{ sent: boolean; error?: string; provider?: string }> {
  if (!isValidCustomerEmail(record.booking.customerEmail)) {
    return { sent: false, error: "Customer email is missing or invalid." };
  }
  const validityMinutes =
    record.quoteValidityMinutes ?? A2A_QUOTE_VALIDITY_DEFAULT_MINUTES;
  const original = resolveA2aOriginalBooking(record);
  const counterOffer = isA2aCounterOffer(
    original,
    record.booking,
    normaliseJourneyAddressLabel,
  );
  const quoteDetails = {
    customerName: record.booking.customerName,
    customerEmail: record.booking.customerEmail.trim(),
    pickupLabel: normaliseJourneyAddressLabel(record.booking.pickupLabel),
    dropoffLabel: normaliseJourneyAddressLabel(record.booking.dropoffLabel),
    tripDate: record.booking.tripDate,
    tripTime: record.booking.tripTime,
    returnJourney: Boolean(record.booking.returnJourney),
    returnDate: String(record.booking.returnDate ?? "").trim(),
    returnTime: String(record.booking.returnTime ?? "").trim(),
    passengers: Number(record.booking.passengers) || 1,
    suitcases: Number(record.booking.suitcases) || 0,
    amountLabel: formatAmountLabel(record.quotedPrice ?? 0),
    reference: record.reference,
    payUrl,
    validityMinutes,
    isCounterOffer: counterOffer,
    originalPickupLabel: normaliseJourneyAddressLabel(original.pickupLabel),
    originalDropoffLabel: normaliseJourneyAddressLabel(original.dropoffLabel),
    originalTripDate: original.tripDate,
    originalTripTime: original.tripTime,
    originalReturnJourney: Boolean(original.returnJourney),
    originalReturnDate: String(original.returnDate ?? "").trim(),
    originalReturnTime: String(original.returnTime ?? "").trim(),
    originalPassengers: Number(original.passengers) || 1,
    originalSuitcases: Number(original.suitcases) || 0,
  };
  const to = record.booking.customerEmail.trim();
  const centreEnv = env as unknown as EmailCentreEnv;
  // Stage 2 group 2: via the Email Centre once "personal_quote" is live. One per approval; a held
  // email is re-checked before sending (still approved, unpaid, unexpired, not superseded).
  if (routeToEmailCentre(centreEnv, PERSONAL_QUOTE_EMAIL_TYPE, { to, isTest: false })) {
    // An approval's key comes from what was quoted (price, and the approval it replaces), not from
    // the moment it was pressed, so two presses of the same approval share one key and the Email
    // Centre sends it once (16 Dec 2026). Resends keep their own key, as before.
    const base = opts.approvalKey
      ? `aq-${record.reference}-${opts.approvalKey}`
      : `aq-${record.reference}-${record.quoteApprovedAt ?? "approved"}`;
    const resendOf = opts.resend ? record.paymentLinkEmailSentAt : undefined;
    const r = await sendCentralEmail(centreEnv, {}, {
      sendKey: `${base}${resendOf?.trim() ? `-resend-${resendOf.trim()}` : ""}`.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 190),
      type: PERSONAL_QUOTE_EMAIL_TYPE,
      to,
      toName: record.booking.customerName,
      ref: record.reference,
      email: buildPersonalQuoteBrandedEmail(quoteDetails),
      ownerCopy: true,
      ...(record.quoteExpiresAt ? { notAfter: record.quoteExpiresAt } : {}),
      relevance: { kind: "a2a_quote_payable", ref: `${record.reference}|${record.quoteApprovedAt ?? ""}` },
    });
    const ok = r.status === "accepted" || r.status === "delivered" || r.status === "delivery_delayed";
    return ok ? { sent: true, provider: "email_centre" } : { sent: false, error: `Email Centre: ${r.status}${r.error ? ` (${r.error})` : ""}` };
  }
  const email = buildA2aQuotePaymentLinkEmail(quoteDetails);
  const result = await trySendResendOnlyCustomerEmail(env, {
    to: record.booking.customerEmail.trim(),
    toName: record.booking.customerName,
    subject: email.subject,
    body: email.text,
    htmlBody: email.html,
  });
  return {
    sent: result.sent,
    error: result.error,
    ...(result.provider ? { provider: result.provider } : {}),
  };
}

/**
 * Owner edits journey details on an awaiting A2A quote before approving.
 * Saved pickup / destination / date / time (and return) become what the
 * customer sees in the payment email and pay page after Approve Quote.
 */
export async function handleOwnerUpdateA2aQuoteJourney(
  request: Request,
  env: A2aQuoteEnv,
  body: Record<string, unknown>,
): Promise<
  | { ok: true; record: ReturnType<typeof toOwnerSummary> }
  | { error: string; status: number }
> {
  if (!ownerAuthorized(request, env)) {
    return { error: "Unauthorized", status: 401 };
  }

  const reference = String(body.reference ?? "").trim();
  if (!reference) return { error: "Reference is required.", status: 400 };

  const existing = await getA2aQuoteByReference(env.TRACKING_STORE, reference);
  if (!existing) return { error: "Quote request not found.", status: 404 };
  if (existing.status !== "AWAITING_QUOTE") {
    return {
      error: "Journey details can only be edited before the quote is approved.",
      status: 409,
    };
  }

  const pickupLabel = normaliseJourneyAddressLabel(String(body.pickupLabel ?? ""));
  const dropoffLabel = normaliseJourneyAddressLabel(String(body.dropoffLabel ?? ""));
  const tripDate = String(body.tripDate ?? "").trim();
  const tripTime = String(body.tripTime ?? "").trim();
  if (!pickupLabel || !dropoffLabel) {
    return { error: "Pickup and destination are required.", status: 400 };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tripDate)) {
    return { error: "Enter a valid pickup date (YYYY-MM-DD).", status: 400 };
  }
  if (!/^\d{2}:\d{2}$/.test(tripTime)) {
    return { error: "Enter a valid pickup time (HH:MM).", status: 400 };
  }

  const returnJourney = Boolean(
    body.returnJourney === true ||
      body.returnJourney === "true" ||
      existing.booking.returnJourney,
  );
  let returnDate = String(body.returnDate ?? existing.booking.returnDate ?? "").trim();
  let returnTime = String(body.returnTime ?? existing.booking.returnTime ?? "").trim();
  if (returnJourney) {
    if (returnDate && !/^\d{4}-\d{2}-\d{2}$/.test(returnDate)) {
      return { error: "Enter a valid return date (YYYY-MM-DD).", status: 400 };
    }
    if (returnTime && !/^\d{2}:\d{2}$/.test(returnTime)) {
      return { error: "Enter a valid return time (HH:MM).", status: 400 };
    }
  } else {
    returnDate = "";
    returnTime = "";
  }

  const passengersRaw = body.passengers;
  const suitcasesRaw = body.suitcases;
  const passengers =
    passengersRaw === undefined || passengersRaw === null || passengersRaw === ""
      ? Number(existing.booking.passengers) || 1
      : Math.max(1, Math.min(7, Math.floor(Number(passengersRaw)) || 1));
  const suitcases =
    suitcasesRaw === undefined || suitcasesRaw === null || suitcasesRaw === ""
      ? Number(existing.booking.suitcases) || 0
      : Math.max(0, Math.min(20, Math.floor(Number(suitcasesRaw)) || 0));

  const capacityError = businessClassPassengerLimitError(existing.booking.vehicle, passengers);
  if (capacityError) return { error: capacityError, status: 400 };

  const addressesChanged =
    pickupLabel !== normaliseJourneyAddressLabel(existing.booking.pickupLabel) ||
    dropoffLabel !== normaliseJourneyAddressLabel(existing.booking.dropoffLabel);

  let journeyDistance = String(existing.booking.journeyDistance ?? "").trim();
  let journeyDuration = String(existing.booking.journeyDuration ?? "").trim();

  const bodyDistance = String(body.journeyDistance ?? "").trim();
  const bodyDuration = String(body.journeyDuration ?? "").trim();
  if (bodyDistance) journeyDistance = bodyDistance;
  if (bodyDuration) journeyDuration = bodyDuration;

  // When addresses change and the client did not supply fresh metrics, try the Worker resolver.
  if (addressesChanged && (!bodyDistance || !bodyDuration)) {
    try {
      const metrics = await resolveWorkerTripRouteMetrics({
        pickupAddress: pickupLabel,
        dropoffAddress: dropoffLabel,
        googlePlacesApiKey: env.GOOGLE_PLACES_API_KEY,
        // A request the owner prices by hand, not an automatic quote (#1451).
        allowOutsideIreland: true,
      });
      if (metrics) {
        journeyDistance = formatJourneyDistance(metrics.distanceKm);
        journeyDuration = formatJourneyDuration(metrics.durationMinutes);
      }
    } catch {
      // Keep previous / client-supplied metrics if Worker route lookup fails.
    }
  }

  const nowIso = new Date().toISOString();
  const originalBooking = existing.originalBooking
    ? existing.originalBooking
    : { ...existing.booking };
  const nextBooking = {
    ...existing.booking,
    pickupLabel,
    dropoffLabel,
    tripDate,
    tripTime,
    returnJourney,
    returnDate,
    returnTime,
    passengers,
    suitcases,
  } as A2aQuoteRequestRecord["booking"];
  if (journeyDistance) nextBooking.journeyDistance = journeyDistance;
  else delete nextBooking.journeyDistance;
  if (journeyDuration) nextBooking.journeyDuration = journeyDuration;
  else delete nextBooking.journeyDuration;

  const next: A2aQuoteRequestRecord = {
    ...existing,
    originalBooking,
    booking: nextBooking,
    updatedAt: nowIso,
  };

  await saveA2aQuoteRequest(env.TRACKING_STORE, next);
  return { ok: true, record: toOwnerSummary(next) };
}

/**
 * Owner Approve Quote: set price and validity, then email the payment/booking link.
 * Missing airport flight details defer checkout until the customer completes them.
 */
type A2aApproveResult =
  | {
      ok: true;
      record: ReturnType<typeof toOwnerSummary>;
      payUrl: string;
      paymentEmailSent: boolean;
      paymentEmailError?: string;
    }
  | { error: string; status: number; code?: string };

/** Test seams only; production uses the real payment provider and email sender. */
export type A2aApproveDeps = {
  createCheckout?: typeof createHostedCheckout;
  sendPaymentEmail?: typeof sendA2aPaymentEmail;
  /** Cancels a payment page that was made but never sent, so it can never be paid. */
  expireCheckout?: (checkoutId: string) => Promise<void>;
  /** The provider's own status of a payment page: open, closed (expired), paid, or unknown. */
  checkoutStatus?: (checkoutId: string) => Promise<"open" | "closed" | "paid" | "unknown">;
  /** Operational alert to the owner (no customer details). */
  alertOwner?: (subject: string, body: string) => Promise<unknown>;
  now?: () => Date;
};

export async function handleOwnerApproveA2aQuote(
  request: Request,
  env: A2aQuoteEnv,
  body: Record<string, unknown>,
  deps: A2aApproveDeps = {},
): Promise<A2aApproveResult> {
  if (!ownerAuthorized(request, env)) {
    return { error: "Unauthorized", status: 401 };
  }

  const reference = String(body.reference ?? "").trim();
  if (!reference) return { error: "Reference is required.", status: 400 };

  const quotedPrice = normalizeA2aQuotedPriceGbp(body.quotedPrice ?? body.quotePrice);
  if (quotedPrice == null) {
    return { error: "Enter a valid Quote Price (£) between 1 and 5000.", status: 400 };
  }

  const validityMinutes = normalizeA2aQuoteValidityMinutes(
    body.validityMinutes ?? body.quoteValidityMinutes ?? A2A_QUOTE_VALIDITY_DEFAULT_MINUTES,
  );
  if (validityMinutes == null) {
    return {
      error: "Enter how long the quote is valid in whole minutes (e.g. 1, 10, or 60).",
      status: 400,
    };
  }

  const existing = await getA2aQuoteByReference(env.TRACKING_STORE, reference);
  if (!existing) return { error: "Quote request not found.", status: 404 };
  if (existing.status === "CONFIRMED" || existing.paymentReference) {
    return { error: "This quote has already been paid.", status: 409 };
  }
  if (existing.status === "CANCELLED") {
    return { error: "This quote request was cancelled.", status: 409 };
  }

  // Owner decision 16 Dec 2026: approving the same open quote again (same price, same journey) is
  // a repeated press, not a revision. Refused unless the owner confirms they mean to send it again.
  // A changed price or journey is a revision and goes out as before; Resend email is unaffected.
  const confirmIdenticalReissue = body.confirmIdenticalReissue === true;
  if (!confirmIdenticalReissue && isIdenticalOpenA2aApproval(existing, { quotedPrice }, new Date())) {
    return {
      error:
        `This exact quote (£${quotedPrice.toFixed(2)}, same journey) was already sent and is still open. ` +
        "Nothing was sent again. Use Resend email to send the same quote again, or change the price to send a revision.",
      status: 409,
      code: "identical_quote_open",
    };
  }

  const capacityError = businessClassPassengerLimitError(existing.booking.vehicle, existing.booking.passengers);
  if (capacityError) return { error: capacityError, status: 400 };

  if (!cardPaymentsConfigured(env, existing.booking.customerEmail)) {
    return { error: "Card payments are not configured on the Worker.", status: 503 };
  }
  if (!pendingCheckoutStoreConfigured(env.TRACKING_STORE)) {
    return { error: "Booking store is not configured.", status: 503 };
  }

  // One approval at a time per quote request, claimed atomically BEFORE any payment page is made
  // (PR #1207 review, 16 Dec 2026). Two simultaneous presses: one runs, the other is told it is
  // already in progress. A retry of a finished approval (same price, validity, journey and the
  // approval it replaces) gets the stored result back: no new payment page, no second email.
  const coordinator = env.QUOTE_LEAD_COORDINATOR;
  if (!coordinator) return { error: "Approval lock is not configured on the Worker.", status: 503 };
  const replaces = existing.status === "QUOTE_APPROVED_AWAITING_PAYMENT" ? existing.quoteApprovedAt ?? "open" : existing.status;
  const requestId = String(body.requestId ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  const approvalKey = `p${Math.round(quotedPrice * 100)}-v${validityMinutes}-after-${replaces}${confirmIdenticalReissue ? `-again-${requestId || "confirmed"}` : ""}`;
  const digest = `${approvalKey}|${a2aBookingFingerprint(existing.booking)}`;
  const claimName = `a2a-approve:${reference}`.slice(0, 480);
  const token = crypto.randomUUID();
  const claim = await approvalBegin(coordinator, claimName, { token, digest, leaseSeconds: 120 });
  if (claim.state === "busy") {
    return {
      error: "This quote is already being approved. Nothing was sent twice — refresh in a moment to see the result.",
      status: 409,
      code: "approval_in_progress",
    };
  }
  if (claim.state === "complete") return claim.result as A2aApproveResult;
  // The same approval was interrupted after its payment page was made (and perhaps emailed): carry on
  // from there with the same page, so the saved quote matches what the customer received.
  const resume: ApprovalProgress | undefined = claim.state === "resume" ? claim.progress : undefined;
  const recordProgress = (progress: ApprovalProgress) => approvalProgress(coordinator, claimName, { token, progress });
  // A payment page counts as cancelled only when the provider confirms it (third review, 14:57).
  const statusOf = async (checkoutId: string): Promise<"open" | "closed" | "paid" | "unknown"> => {
    try {
      if (deps.checkoutStatus) return await deps.checkoutStatus(checkoutId);
      if (!isStripeCheckoutId(checkoutId)) return "unknown";
      configureStripe(env as never);
      const s = (await getStripeCheckoutAsSumUp(checkoutId)).status;
      return s === "PAID" ? "paid" : s === "EXPIRED" ? "closed" : "open";
    } catch {
      return "unknown";
    }
  };
  /** Cancels a page that was never sent. "cancelled" only when verified; otherwise the page is flagged. */
  const expireUnsentCheckout = async (checkoutId: string, why: string): Promise<"cancelled" | "uncertain" | "paid"> => {
    try {
      if (deps.expireCheckout) await deps.expireCheckout(checkoutId);
      else if (isStripeCheckoutId(checkoutId)) {
        configureStripe(env as never);
        await expireStripeCheckoutSession(checkoutId);
      }
    } catch (error) {
      console.warn(JSON.stringify({ event: "a2a_unsent_checkout_expiry_failed", reference, why, message: error instanceof Error ? error.message : "unknown" }));
    }
    const status = await statusOf(checkoutId);
    if (status === "closed") {
      // Confirmed closed: off the list. If that fails it is simply checked (and found closed) again next time.
      await approvalUnresolved(coordinator, claimName, { checkoutId, remove: true }).catch(() => undefined);
      await env.TRACKING_STORE.delete(unsentFlagKey).catch(() => undefined);
      return "cancelled";
    }
    // Not confirmed: kept in the quote's durable approval record, checked again before any other payable link.
    // If it cannot be recorded, this throws: the caller stops, and nothing more is sent.
    await approvalUnresolved(coordinator, claimName, { checkoutId });
    return status === "paid" ? "paid" : "uncertain";
  };
  /** Older flag location (before the durable record), still honoured when present. */
  const unsentFlagKey = `a2a-unsent-checkout:${reference}`;
  // How the claim is closed when the approval returns: "auto" (finished, or failed and retryable),
  // "complete" (keep this answer for retries of the same approval) or "discard" (forget it entirely).
  let finish: "auto" | "complete" | "discard" = "auto";

  const run = async (): Promise<A2aApproveResult> => {
    const now = deps.now?.() ?? new Date();
    const approvedAt = resume?.approvedAt ?? now.toISOString();
    const quoteExpiresAt = computeA2aQuoteExpiresAtIso(approvedAt, validityMinutes);
    const siteOrigin = siteOriginFrom(env, request);

    // An interrupted approval retried after its quote's validity ran out (second review, 12:43).
    // Never send an expired quote. Reconcile what the customer already has, and ask for a fresh quote.
    if (resume && Date.parse(quoteExpiresAt) <= now.getTime()) {
      const expiredAt = quoteExpiresAt.slice(11, 16);
      if (resume.emailSent && resume.emailPayUrl) {
        // The customer received this quote. Save it exactly as sent, so the dashboard matches their email.
        const asSent: A2aQuoteRequestRecord = {
          ...existing,
          originalBooking: existing.originalBooking ?? { ...existing.booking },
          status: "QUOTE_APPROVED_AWAITING_PAYMENT",
          quotedPrice,
          quoteApprovedAt: approvedAt,
          quoteValidityMinutes: validityMinutes,
          quoteExpiresAt,
          quoteApprovedBookingFingerprint: a2aBookingFingerprint(existing.booking),
          checkoutId: resume.checkout?.checkoutId,
          checkoutReference: resume.checkout?.checkoutReference,
          paymentUrl: resume.checkout?.paymentUrl,
          paymentLinkEmailSentAt: approvedAt,
          paymentLinkEmailPayUrl: resume.emailPayUrl,
          updatedAt: now.toISOString(),
        };
        await saveA2aQuoteRequest(env.TRACKING_STORE, asSent);
        finish = "complete";
        return {
          error:
            `This quote was emailed to the customer but expired at ${expiredAt} UTC before it finished saving. ` +
            "It is now saved exactly as the customer received it. Nothing was sent again. Approve again to send a fresh quote.",
          status: 409,
          code: "quote_expired_before_finish",
        };
      }
      if (resume.emailAttempted) {
        // The email call was made but its outcome is unknown: it may have reached the customer. Treat it as
        // possibly sent: save it as such, do not cancel the link they may hold, and send nothing again.
        const maybeSent: A2aQuoteRequestRecord = {
          ...existing,
          originalBooking: existing.originalBooking ?? { ...existing.booking },
          status: "QUOTE_APPROVED_AWAITING_PAYMENT",
          quotedPrice,
          quoteApprovedAt: approvedAt,
          quoteValidityMinutes: validityMinutes,
          quoteExpiresAt,
          quoteApprovedBookingFingerprint: a2aBookingFingerprint(existing.booking),
          checkoutId: resume.checkout?.checkoutId,
          checkoutReference: resume.checkout?.checkoutReference,
          paymentUrl: resume.checkout?.paymentUrl,
          paymentLinkEmailPayUrl: resume.checkout?.paymentUrl || buildA2aQuotePayUrl(siteOrigin, existing.paymentToken),
          paymentLinkEmailDeliveryUncertain: true,
          updatedAt: now.toISOString(),
        };
        await saveA2aQuoteRequest(env.TRACKING_STORE, maybeSent);
        finish = "complete";
        return {
          error:
            `This quote expired at ${expiredAt} UTC, and its email may or may not have reached the customer (the send was interrupted). ` +
            "It is saved as possibly sent, and nothing was sent again. Check the Email Centre, then approve again to send a fresh quote.",
          status: 409,
          code: "quote_expired_email_uncertain",
        };
      }
      // Never sent: cancel the unsent payment page and forget this approval, so the next press is a fresh quote.
      const cancelled = resume.checkout?.checkoutId ? await expireUnsentCheckout(resume.checkout.checkoutId, "expired before sending") : "cancelled";
      finish = "discard";
      return {
        error:
          `This quote's validity ran out at ${expiredAt} UTC before it could be sent. Nothing was sent to the customer. ` +
          (cancelled === "cancelled"
            ? "The unsent payment page has been cancelled. Approve again to send a fresh quote."
            : cancelled === "paid"
              ? "Its unsent payment page shows as PAID with the payment provider: check that payment before doing anything else."
              : "Its unsent payment page could not be confirmed as cancelled; it is flagged and will be checked again before another payment link is sent."),
        status: 409,
        code: "quote_expired_before_send",
      };
    }
    const payPageUrl = buildA2aQuotePayUrl(siteOrigin, existing.paymentToken);
    const checkoutReference = `${existing.reference}-${Date.now().toString(36)}`.slice(0, 100);
    const redirectUrl = `${siteOrigin}/booking-confirmed/?payment=return`;

    // Collect missing arrival details on our approved booking page before creating
    // a hosted checkout. Address-only journeys keep their existing payment path.
    // A page from an earlier interrupted approval that could not be confirmed cancelled: settle it first.
    if (!resume) {
      // The durable list came with the claim itself, so if it could not be read no claim was taken.
      let legacy: { checkoutId?: string } | null;
      try {
        legacy = (await env.TRACKING_STORE.get(unsentFlagKey, "json")) as { checkoutId?: string } | null;
      } catch {
        return { error: "Couldn't check earlier payment pages for this quote just now. Nothing was sent. Try again in a minute.", status: 503, code: "reconciliation_unavailable" };
      }
      const pending = [...new Set([...(claim.unresolved ?? []), ...(legacy?.checkoutId ? [legacy.checkoutId] : [])])];
      for (const earlier of pending) {
        const settled = await expireUnsentCheckout(earlier, "rechecked before a new link");
        if (settled !== "cancelled") {
          return {
            error:
              settled === "paid"
                ? "An earlier payment page for this quote that was never emailed shows as PAID. Check that payment before sending another link. Nothing was sent."
                : "An earlier payment page for this quote (never emailed) could not be confirmed as cancelled yet. Nothing was sent. Try again in a few minutes.",
            status: 409,
            code: settled === "paid" ? "unsent_page_paid" : "unsent_page_unconfirmed",
          };
        }
      }
    }
    let checkout: SumUpCheckoutResult | null = resume?.checkout ? (resume.checkout as SumUpCheckoutResult) : null;
    // Shared reservations (Stage 2c, when enforced): no payment page is made in advance; the
    // customer's payment page creates one (and claims the time) when they pay.
    if (!resume && approvedQuoteFlightBlockers(existing.booking).length === 0 && reservationsMode(env as never) !== "enforce") {
      try {
        checkout = await (deps.createCheckout ?? createHostedCheckout)(
          env,
          {
            amount: quotedPrice,
            description: `A2A quote ${existing.reference}`.slice(0, 140),
            checkoutReference,
            redirectUrl,
          },
          { customerEmail: existing.booking.customerEmail, siteOrigin },
        );
      } catch (err) {
        return {
          error: err instanceof Error ? err.message : "Could not create the card payment",
          status: 502,
        };
      }
    }
    // Record the payment page before anything can reach the customer. If this cannot be recorded,
    // stop: the page was never sent, and a retry starts cleanly.
    if (!resume) {
      try {
        await recordProgress({ approvedAt, checkout: checkout ? { checkoutId: checkout.checkoutId, checkoutReference: checkout.checkoutReference, paymentUrl: checkout.paymentUrl } : null });
      } catch (error) {
        // Not recorded, so a retry will make a new page: cancel this one now, as it will never be sent.
        if (checkout) {
          const unsent = checkout.checkoutId;
          await expireUnsentCheckout(unsent, "progress not recorded").catch(async () => {
            // The durable record is what just failed: leave a note in the booking store as well, so the page is
            // still checked before any new link. (It was never emailed, so nobody has its link.)
            await env.TRACKING_STORE.put(unsentFlagKey, JSON.stringify({ checkoutId: unsent, why: "progress not recorded", flaggedAt: new Date().toISOString() })).catch(async (e) => {
              // Residual case (review of 8a0e8e9): neither store took the note, so it is only logged. Tell the owner
              // straight away, so the unsent page can be checked by hand. Reference and page ID only.
              console.error(JSON.stringify({ event: "a2a_unsent_checkout_unrecorded", reference, checkoutId: unsent, message: e instanceof Error ? e.message : "unknown" }));
              const subject = `Check payment page for quote ${reference}`;
              const body = [
                `A payment page for quote ${reference} was made but never emailed, and the system could not confirm it was cancelled or record it for checking.`,
                `Stripe page ID: ${unsent}`,
                "Nothing was sent to the customer. Please check this page in Stripe and expire it if it is still open, before approving the quote again.",
              ].join("\n\n");
              const owner = (env as { BOOKING_NOTIFICATION_EMAIL?: string; BOOKING_TO_EMAIL?: string });
              await (deps.alertOwner
                ? deps.alertOwner(subject, body)
                : trySendOwnerOperationalEmail(env as never, { to: owner.BOOKING_NOTIFICATION_EMAIL?.trim() || owner.BOOKING_TO_EMAIL?.trim() || BUSINESS_MAILBOX, subject, body })
              ).catch(() => undefined);
            });
          });
        }
        throw error;
      }
    }

    if (checkout) await savePendingCheckout(env.TRACKING_STORE, {
      checkoutId: checkout.checkoutId,
      checkoutReference: checkout.checkoutReference,
      amount: quotedPrice,
      booking: existing.booking,
      createdAt: approvedAt,
      a2aQuoteToken: existing.paymentToken,
      a2aQuoteReference: existing.reference,
    });

    const originalBooking = existing.originalBooking
      ? existing.originalBooking
      : { ...existing.booking };
    const counterOffer = isA2aCounterOffer(
      originalBooking,
      existing.booking,
      normaliseJourneyAddressLabel,
    );

    const record: A2aQuoteRequestRecord = {
      ...existing,
      originalBooking,
      status: "QUOTE_APPROVED_AWAITING_PAYMENT",
      quotedPrice,
      quoteApprovedAt: approvedAt,
      quoteValidityMinutes: validityMinutes,
      quoteExpiresAt,
      quoteApprovedBookingFingerprint: a2aBookingFingerprint(existing.booking),
      checkoutId: checkout?.checkoutId,
      checkoutReference: checkout?.checkoutReference,
      paymentUrl: checkout?.paymentUrl,
      isCounterOffer: counterOffer,
      updatedAt: approvedAt,
    };

    // Hosted payment only when all required booking details are already present.
    const emailPayUrl = resume?.emailSent && resume.emailPayUrl ? resume.emailPayUrl : checkout?.paymentUrl || payPageUrl;
    // Same key for the same approval (a retry can never send twice); a confirmed re-send has its own.
    // Resumed after the email already went: it is not sent again.
    // Recorded before the call, so an interrupted send is never later reported as "not sent".
    if (!resume?.emailSent) await recordProgress({ emailAttempted: true });
    const send = resume?.emailSent
      ? { sent: true as const }
      : await (deps.sendPaymentEmail ?? sendA2aPaymentEmail)(env, record, emailPayUrl, { approvalKey });
    if (send.sent && !resume?.emailSent) {
      // Best effort: if this is not recorded, the email's own idempotency key still stops a second send,
      // and the retry reuses the same payment page, so the link stays the same.
      await recordProgress({ emailSent: true, emailPayUrl }).catch(() => undefined);
    }
    const next: A2aQuoteRequestRecord = send.sent
      ? {
          ...record,
          paymentLinkEmailSentAt: approvedAt,
          paymentLinkEmailPayUrl: emailPayUrl,
        }
      : record;

    await saveA2aQuoteRequest(env.TRACKING_STORE, next);

    return {
      ok: true,
      record: toOwnerSummary(next),
      payUrl: emailPayUrl,
      paymentEmailSent: send.sent,
      ...(send.error ? { paymentEmailError: send.error } : {}),
    };
  };

  let outcome: A2aApproveResult;
  try {
    outcome = await run();
  } catch (error) {
    // Release the claim (keeping any recorded progress) so the owner can simply try again.
    await approvalFinish(coordinator, claimName, { token, failed: true }).catch(() => undefined);
    throw error;
  }
  // A failure before anything reached the customer can be retried; a finished approval is kept
  // so a retry returns this same result.
  // (finish is set inside run(); read it through its declared type.)
  const mode = finish as "auto" | "complete" | "discard";
  const closing =
    mode === "discard"
      ? { token, failed: true, discard: true }
      : mode === "complete" || !("error" in outcome)
        ? { token, result: outcome }
        : { token, failed: true };
  await approvalFinish(coordinator, claimName, closing).catch(() => undefined);
  return outcome;
}

/**
 * Resend the personalised price + SumUp payment link email for an approved quote.
 * Only reports success when Resend accepts the message.
 */
export async function handleOwnerResendA2aPaymentEmail(
  request: Request,
  env: A2aQuoteEnv,
  body: Record<string, unknown>,
): Promise<
  | {
      ok: true;
      record: ReturnType<typeof toOwnerSummary>;
      payUrl: string;
      paymentEmailSent: true;
    }
  | { error: string; status: number }
> {
  if (!ownerAuthorized(request, env)) {
    return { error: "Unauthorized", status: 401 };
  }

  const reference = String(body.reference ?? "").trim();
  if (!reference) return { error: "Reference is required.", status: 400 };

  const existing = await getA2aQuoteByReference(env.TRACKING_STORE, reference);
  if (!existing) return { error: "Quote request not found.", status: 404 };

  const record = await maybeExpireRecord(env.TRACKING_STORE, existing);
  if (record.status === "CONFIRMED" || record.paymentReference || record.paidAt) {
    return { error: "This quote has already been paid.", status: 409 };
  }
  if (record.status === "CANCELLED") {
    return { error: "This quote request was cancelled.", status: 409 };
  }
  if (record.status === "EXPIRED") {
    return { error: "This quote has expired.", status: 409 };
  }
  if (record.status !== "QUOTE_APPROVED_AWAITING_PAYMENT") {
    return { error: "Approve the quote before sending a payment email.", status: 409 };
  }
  if (!isA2aQuotePayable(record)) {
    return { error: A2A_QUOTE_EXPIRED_CUSTOMER_MESSAGE, status: 409 };
  }
  if (!isValidCustomerEmail(record.booking.customerEmail)) {
    return { error: "Customer email is missing or invalid.", status: 400 };
  }

  const siteOrigin = siteOriginFrom(env, request);
  const payPageUrl = buildA2aQuotePayUrl(siteOrigin, record.paymentToken);
  const emailPayUrl = approvedQuoteFlightBlockers(record.booking).length > 0
    ? payPageUrl
    : (record.paymentUrl || record.paymentLinkEmailPayUrl || "").trim() || payPageUrl;

  const send = await sendA2aPaymentEmail(env, record, emailPayUrl, { resend: true });
  if (!send.sent) {
    return { error: send.error || "Could not send payment email.", status: 502 };
  }

  const sentAt = new Date().toISOString();
  const next: A2aQuoteRequestRecord = {
    ...record,
    paymentLinkEmailSentAt: sentAt,
    paymentLinkEmailPayUrl: emailPayUrl,
    updatedAt: sentAt,
  };
  await saveA2aQuoteRequest(env.TRACKING_STORE, next);

  return {
    ok: true,
    record: toOwnerSummary(next),
    payUrl: emailPayUrl,
    paymentEmailSent: true,
  };
}

export async function resolveA2aQuoteForPayment(
  store: KVNamespace,
  token: string,
): Promise<
  | { ok: true; record: A2aQuoteRequestRecord }
  | { error: string; status: number }
> {
  const existing = await getA2aQuoteByToken(store, token);
  if (!existing) {
    return { error: "This quote link is invalid or no longer available.", status: 404 };
  }
  const record = await maybeExpireRecord(store, existing);
  if (record.status === "EXPIRED") {
    return { error: A2A_QUOTE_EXPIRED_CUSTOMER_MESSAGE, status: 410 };
  }
  if (record.status === "CONFIRMED" || record.paymentReference) {
    return { error: "This quote has already been paid.", status: 409 };
  }
  if (!isA2aQuotePayable(record)) {
    return { error: A2A_QUOTE_EXPIRED_CUSTOMER_MESSAGE, status: 410 };
  }
  return { ok: true, record };
}

export async function markA2aQuotePaid(
  store: KVNamespace,
  tokenOrReference: string,
  paymentReference: string,
  checkoutId?: string,
): Promise<void> {
  let record =
    (await getA2aQuoteByToken(store, tokenOrReference)) ??
    (await getA2aQuoteByReference(store, tokenOrReference));
  if (!record) return;
  if (record.paymentReference || record.status === "CONFIRMED") return;
  const now = new Date().toISOString();
  const next: A2aQuoteRequestRecord = {
    ...record,
    status: "CONFIRMED",
    paymentReference,
    paidAt: now,
    updatedAt: now,
    ...(checkoutId ? { checkoutId } : {}),
  };
  await saveA2aQuoteRequest(store, next);

  // Quote sent from an Owner Enquiries card: mark that enquiry paid as well.
  // Calendar / paid-booking records come from the normal checkout finalize path.
  const jobId = record.bookingJobId?.trim();
  if (jobId) {
    try {
      const job = await getBookingJob(store, jobId);
      if (job && job.status !== "paid") {
        await saveBookingJob(store, {
          ...job,
          status: "paid",
          paidAt: now,
          paymentReference,
          amountPaidLabel:
            typeof record.quotedPrice === "number"
              ? formatAmountLabel(record.quotedPrice)
              : job.sentQuotePriceLabel,
        });
      }
    } catch (err) {
      console.error("Could not mark enquiry job paid from quote", err);
    }
  }
}
