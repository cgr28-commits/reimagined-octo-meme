/**
 * 5% loyalty offer (once the "return journey offer"): hourly processor, owner send, public link lookup.
 */

import { getBookingSettings } from "./booking-settings-store";
import { corsHeaders } from "../shared/google-places";
import { BUSINESS_WEBSITE } from "../shared/business-email";
import { buildLoyaltyOfferWhatsAppMessage, loyaltyOfferProblemMessage } from "../shared/loyalty-offer";
import {
  RETURN_OFFER_CONFIG,
  airportDisplayName,
  buildReturnOfferAdminSummary,
  buildReturnOfferCustomerUrl,
  buildReturnOfferPublicSnapshot,
  evaluateReturnOfferAccess,
  generateReturnOfferId,
  generateReturnOfferToken,
  hasCorrespondingReturnBooking,
  hashReturnOfferToken,
  isReturnOfferAirportJourney,
  normalizeReturnOfferToken,
  paidBookingToReturnOfferSnapshot,
  pickManualJourneyCompletedAt,
  planManualReturnOfferSend,
  planReturnOfferProcessing,
  resolveReturnOfferConfig,
  returnOfferExpiresAt,
  type LoyaltyOfferChannel,
  type ReturnOfferRecord,
} from "../shared/return-offer";
import { buildReturnOfferEmail } from "../shared/return-offer-emails";
import { journeyStatusOf } from "../shared/tracking";
import { getPaidBookingRecord, listRecentPaidBookings } from "./paid-booking-store";
import { findTrackingJobsByPaymentReference } from "./tracking-store";
import {
  clearReturnOfferSendClaim,
  getReturnOfferByPaymentReference,
  getReturnOfferByTokenHash,
  listOpenReturnOfferRefs,
  markReturnOfferPreparedForWhatsApp,
  markReturnOfferSent,
  saveReturnOfferRecord,
  tryClaimReturnOfferSend,
  upgradeIssuedOffersOnce,
} from "./return-offer-store";
import { trySendBrandedCustomerEmail, type WorkerEmailEnv } from "./worker-email";
import { ownerAuthorized, type DriverAuthEnv } from "./driver-auth";
import { loyaltyOfferState } from "./loyalty-offer-claims";
import { whatsAppRecipient } from "./whatsapp-templates";

export type ReturnOfferEnv = WorkerEmailEnv &
  DriverAuthEnv & {
    TRACKING_STORE: KVNamespace;
    SITE_ORIGIN?: string;
    /** Which booking is using, or has used, each offer. The final word on single use. */
    BOOKING_CHANGES?: DurableObjectNamespace;
    RETURN_OFFER_LOCAL_TO_AIRPORT_DELAY_HOURS?: string;
    RETURN_OFFER_LAST_MINUTE_LOCAL_DELAY_HOURS?: string;
    RETURN_OFFER_AIRPORT_TO_LOCAL_DELAY_HOURS?: string;
  };

const DEFAULT_SITE_ORIGIN = BUSINESS_WEBSITE;

function siteOrigin(env: ReturnOfferEnv): string {
  return (env.SITE_ORIGIN || DEFAULT_SITE_ORIGIN).replace(/\/$/, "");
}

function jsonResponse(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(origin),
      "Cache-Control": "private, no-store",
    },
  });
}

export function isReturnOfferLookupPath(pathname: string): boolean {
  return (
    pathname === "/return-offers/by-token" || pathname === "/api/return-offers/by-token"
  );
}

export function isManualReturnOfferSendPath(pathname: string): boolean {
  return (
    pathname === "/paid-bookings/return-offer/send" ||
    pathname === "/api/paid-bookings/return-offer/send"
  );
}

export async function resolveJourneyCompletedAt(
  store: KVNamespace,
  paymentReference: string,
): Promise<string | null> {
  const jobs = await findTrackingJobsByPaymentReference(store, paymentReference);
  const outbound =
    jobs.find((job) => job.journeyLeg === "outbound") ??
    jobs.find((job) => job.journeyLeg !== "return") ??
    jobs[0];
  if (!outbound) return null;
  if (outbound.journeyCompletedAt?.trim()) return outbound.journeyCompletedAt.trim();
  if (journeyStatusOf(outbound) === "completed") {
    return outbound.driverUpdatedAt || outbound.trackingStoppedAt || new Date().toISOString();
  }
  return null;
}

async function upsertFromPlan(
  store: KVNamespace,
  existing: ReturnOfferRecord | null,
  booking: ReturnType<typeof paidBookingToReturnOfferSnapshot>,
  plan: ReturnType<typeof planReturnOfferProcessing>,
): Promise<ReturnOfferRecord> {
  const nowIso = new Date().toISOString();
  const airportCode = plan.airportCode || existing?.airportCode;
  const direction = plan.direction || existing?.direction;
  const record: ReturnOfferRecord = {
    id: existing?.id || generateReturnOfferId(),
    originalPaymentReference: booking.paymentReference,
    customerEmail: String(booking.customerEmail ?? "").trim().toLowerCase(),
    customerName: String(booking.customerName ?? "").trim(),
    ...(direction ? { direction } : {}),
    ...(airportCode ? { airportCode, airportName: airportDisplayName(airportCode) } : {}),
    originalPickupLabel: booking.pickupLabel,
    originalDropoffLabel: booking.dropoffLabel,
    tokenHash: existing?.tokenHash || "",
    extraTokenHashes: existing?.extraTokenHashes,
    issuedAt: existing?.issuedAt,
    whatsAppPreparedAt: existing?.whatsAppPreparedAt,
    status: plan.status,
    ineligibleReason: plan.eligible ? undefined : plan.reason,
    scheduledAt: plan.scheduledAt,
    emailSentAt: existing?.emailSentAt,
    sendClaimId: existing?.sendClaimId,
    sendClaimedAt: existing?.sendClaimedAt,
    redeemedAt: existing?.redeemedAt,
    returnBookingPaymentReference: existing?.returnBookingPaymentReference,
    expiresAt: existing?.expiresAt,
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };
  await saveReturnOfferRecord(store, record);
  return record;
}

async function deliverClaimedReturnOfferEmail(input: {
  env: ReturnOfferEnv;
  booking: ReturnType<typeof paidBookingToReturnOfferSnapshot>;
  record: ReturnOfferRecord;
  journeyCompletedAt: string | null;
  candidates: ReturnType<typeof paidBookingToReturnOfferSnapshot>[];
  now: Date;
  config: ReturnType<typeof resolveReturnOfferConfig>;
  planner: "scheduled" | "manual";
}): Promise<"sent" | "skipped" | "error"> {
  const store = input.env.TRACKING_STORE;
  const claim = await tryClaimReturnOfferSend(store, input.booking.paymentReference);
  if (!claim.ok) {
    return "skipped";
  }

  const recheck =
    input.planner === "manual"
      ? planManualReturnOfferSend({
          booking: input.booking,
          existing: { ...claim.record, status: "ELIGIBLE", emailSentAt: undefined },
          correspondingReturnBooked: hasCorrespondingReturnBooking(
            input.booking,
            input.candidates,
          ),
          journeyCompletedAt: input.journeyCompletedAt,
          now: input.now,
          config: input.config,
        })
      : planReturnOfferProcessing({
          booking: input.booking,
          existing: { ...claim.record, status: "SCHEDULED", emailSentAt: undefined },
          correspondingReturnBooked: hasCorrespondingReturnBooking(
            input.booking,
            input.candidates,
          ),
          journeyCompletedAt: input.journeyCompletedAt,
          now: input.now,
          config: input.config,
        });
  if (!recheck.shouldSend || !recheck.eligible) {
    await clearReturnOfferSendClaim(store, input.booking.paymentReference, claim.claimId);
    await upsertFromPlan(store, claim.record, input.booking, recheck);
    return "skipped";
  }

  const rawToken = generateReturnOfferToken();
  const tokenHash = await hashReturnOfferToken(rawToken);
  const ctaUrl = buildReturnOfferCustomerUrl(siteOrigin(input.env), rawToken);
  const email = buildReturnOfferEmail({
    customerName: input.record.customerName,
    ctaUrl,
    expiresAt: returnOfferExpiresAt({ ...claim.record, issuedAt: claim.record.issuedAt || input.now.toISOString() }),
  });
  const send = await trySendBrandedCustomerEmail(input.env, {
    to: input.record.customerEmail,
    toName: input.record.customerName,
    subject: email.subject,
    body: email.text,
    htmlBody: email.html,
  });
  if (!send.sent) {
    await clearReturnOfferSendClaim(store, input.booking.paymentReference, claim.claimId);
    return "error";
  }

  await markReturnOfferSent(store, input.booking.paymentReference, {
    tokenHash,
    claimId: claim.claimId,
  });
  return "sent";
}

export async function processDueReturnOffers(
  env: ReturnOfferEnv,
): Promise<{ scanned: number; scheduled: number; sent: number; skipped: number; errors: number }> {
  const result = { scanned: 0, scheduled: 0, sent: 0, skipped: 0, errors: 0 };
  const store = env.TRACKING_STORE;
  const config = resolveReturnOfferConfig(env);
  const now = new Date();

  await upgradeIssuedOffersOnce(store).catch((error) =>
    console.error("[loyalty-offer] validity upgrade failed", error instanceof Error ? error.message : ""),
  );

  const { returnOffersEnabledSince: since } = await getBookingSettings(store);
  if (!since) return result;

  const recent = await listRecentPaidBookings(store, { days: 90, limit: 200 });
  const snapshots = recent.map(paidBookingToReturnOfferSnapshot);
  const byRef = new Map(snapshots.map((row) => [row.paymentReference, row]));

  const openRefs = await listOpenReturnOfferRefs(store);
  for (const ref of openRefs) {
    if (byRef.has(ref)) continue;
    const paid = await getPaidBookingRecord(store, ref);
    if (paid) byRef.set(ref, paidBookingToReturnOfferSnapshot(paid));
  }

  const candidates = [...byRef.values()];

  for (const booking of candidates) {
    // Keep older bookings in the matching pool, but never send a backlog.
    if (!(Date.parse(booking.createdAt) > Date.parse(since))) continue;
    result.scanned += 1;
    try {
      const existing = await getReturnOfferByPaymentReference(store, booking.paymentReference);
      if (existing?.status === "REDEEMED") {
        continue;
      }

      const correspondingReturnBooked = hasCorrespondingReturnBooking(booking, candidates);
      const journeyCompletedAt = await resolveJourneyCompletedAt(store, booking.paymentReference);
      const plan = planReturnOfferProcessing({
        booking,
        existing,
        correspondingReturnBooked,
        journeyCompletedAt,
        now,
        config,
      });

      if (existing?.status === "SENT" && !plan.shouldSend) {
        continue;
      }

      const record = await upsertFromPlan(store, existing, booking, plan);
      if (record.status === "SCHEDULED" && plan.scheduledAt) result.scheduled += 1;

      if (!plan.shouldSend) {
        result.skipped += 1;
        continue;
      }

      if ((await getBookingSettings(store)).returnOffersEnabledSince !== since) break;
      const delivered = await deliverClaimedReturnOfferEmail({
        env,
        booking,
        record,
        journeyCompletedAt,
        candidates,
        now,
        config,
        planner: "scheduled",
      });
      if (delivered === "sent") result.sent += 1;
      else if (delivered === "error") result.errors += 1;
      else result.skipped += 1;
    } catch {
      result.errors += 1;
    }
  }

  return result;
}

/**
 * Whether this link earns 5% off this journey. The browser only names the link: the status, the expiry,
 * the journey rule and the rate are all decided here. Single use is then enforced by claimLoyaltyOffer.
 */
export async function resolveReturnOfferForPayment(
  store: KVNamespace,
  token: string,
  journey: { pickupLabel: string; dropoffLabel: string; returnJourney?: boolean; isAirportTransfer?: boolean },
): Promise<
  | { ok: true; record: ReturnOfferRecord; discountRate: number }
  | { ok: false; reason: string }
> {
  const normalized = normalizeReturnOfferToken(token);
  if (!normalized || normalized.length < 32) {
    return { ok: false, reason: "invalid_token" };
  }
  const record = await getReturnOfferByTokenHash(store, await hashReturnOfferToken(normalized));
  const access = evaluateReturnOfferAccess(record);
  if (!access.ok || !record) {
    return { ok: false, reason: access.reason };
  }
  if (journey.returnJourney) return { ok: false, reason: "return_booking" };
  if (journey.isAirportTransfer === false || !isReturnOfferAirportJourney(journey.pickupLabel, journey.dropoffLabel)) {
    return { ok: false, reason: "not_airport_transfer" };
  }
  return { ok: true, record, discountRate: RETURN_OFFER_CONFIG.discountRate };
}

export async function handleGetReturnOffer(
  request: Request,
  env: ReturnOfferEnv,
  origin: string | null,
): Promise<Response> {
  const url = new URL(request.url);
  const token = normalizeReturnOfferToken(
    url.searchParams.get("t") || url.searchParams.get("returnOffer") || "",
  );
  if (!token) {
    return jsonResponse({ ok: false, error: loyaltyOfferProblemMessage("invalid_token"), reason: "invalid_token" }, 404, origin);
  }
  const tokenHash = await hashReturnOfferToken(token);
  const record = await getReturnOfferByTokenHash(env.TRACKING_STORE, tokenHash);
  const access = evaluateReturnOfferAccess(record);
  // The booking store can be a minute behind; the claim store is not.
  if (access.ok && record && env.BOOKING_CHANGES) {
    const state = await loyaltyOfferState(env, record.originalPaymentReference).catch(() => null);
    if (state?.redeemedBy) Object.assign(access, { ok: false, reason: "redeemed" });
  }
  if (!access.ok || !record) {
    return jsonResponse(
      { ok: false, error: loyaltyOfferProblemMessage(access.reason), reason: access.reason },
      access.reason === "redeemed" ? 409 : access.reason === "expired" ? 410 : 404,
      origin,
    );
  }

  const quote = buildReturnOfferPublicSnapshot(record);
  // Only include a short given name after validating the private offer link.
  const name = record.customerName?.trim().split(/\s+/)[0] ?? "";
  const firstName = /^[\p{L}\p{M}’'-]{1,40}$/u.test(name) ? name : undefined;
  return jsonResponse(
    {
      ok: true,
      tokenValid: true,
      quote: { ...quote, firstName },
    },
    200,
    origin,
  );
}

export async function handleManualReturnOfferSend(
  request: Request,
  env: ReturnOfferEnv,
  origin: string | null,
): Promise<Response> {
  if (!ownerAuthorized(request, env)) {
    return jsonResponse(
      { error: "Unauthorized — use OWNER_ACCESS_KEY to send an offer." },
      401,
      origin,
    );
  }
  if (request.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405, origin);
  }

  const body = (await request.json().catch(() => null)) as
    | { paymentReference?: string; channel?: string }
    | null;
  const channel: LoyaltyOfferChannel = body?.channel === "whatsapp" ? "whatsapp" : "email";
  const paymentReference = String(body?.paymentReference ?? "").trim();
  if (!paymentReference) {
    return jsonResponse({ error: "Missing paymentReference" }, 400, origin);
  }

  const store = env.TRACKING_STORE;
  const paid = await getPaidBookingRecord(store, paymentReference);
  if (!paid) {
    return jsonResponse({ error: "Booking not found" }, 404, origin);
  }

  const booking = paidBookingToReturnOfferSnapshot(paid);
  const existing = await getReturnOfferByPaymentReference(store, paymentReference);
  const recent = await listRecentPaidBookings(store, { days: 90, limit: 200 });
  const candidates = recent.map(paidBookingToReturnOfferSnapshot);
  if (!candidates.some((row) => row.paymentReference === booking.paymentReference)) {
    candidates.push(booking);
  }
  const correspondingReturnBooked = hasCorrespondingReturnBooking(booking, candidates);
  const journeyCompletedAt = pickManualJourneyCompletedAt({
    trackingCompletedAt: await resolveJourneyCompletedAt(store, paymentReference),
    outboundCompletedAt: paid.outboundCompletedAt,
    returnCompletedAt: paid.returnCompletedAt,
  });
  const now = new Date();
  const config = resolveReturnOfferConfig(env);
  const plan = planManualReturnOfferSend({
    channel,
    booking,
    existing,
    correspondingReturnBooked,
    journeyCompletedAt,
    now,
    config,
  });

  const summary = () =>
    buildReturnOfferAdminSummary({
      booking,
      record: existing,
      correspondingReturnBooked,
      journeyCompletedAt,
      now,
    });

  if (!plan.shouldSend) {
    const status =
      plan.reason === "offer_already_sent" || plan.reason === "offer_already_redeemed"
        ? 409
        : 400;
    return jsonResponse(
      {
        ok: false,
        error:
          plan.reason === "offer_already_sent"
            ? "This offer has already been emailed. You can still copy it for WhatsApp."
            : plan.reason === "offer_already_redeemed"
              ? "This offer has already been used."
              : plan.reason === "awaiting_completion"
                ? "This journey is not marked completed yet."
                : plan.reason === "missing_email"
                  ? "No valid customer email on this booking. Use WhatsApp instead."
                  : "This booking is not eligible for the 5% offer.",
        reason: plan.reason,
        returnOffer: summary(),
      },
      status,
      origin,
    );
  }

  const record = await upsertFromPlan(store, existing, booking, {
    ...plan,
    status: existing?.status === "SENT" ? "SENT" : "ELIGIBLE",
  });
  if (channel === "whatsapp") {
    // Nothing is sent from here: the owner sends the message himself from his own WhatsApp.
    const token = generateReturnOfferToken();
    const saved = await markReturnOfferPreparedForWhatsApp(store, record, await hashReturnOfferToken(token));
    const message = buildLoyaltyOfferWhatsAppMessage(buildReturnOfferCustomerUrl(siteOrigin(env), token));
    const recipient = whatsAppRecipient(paid.mobileNumber);
    return jsonResponse(
      {
        ok: true,
        paymentReference,
        channel,
        message,
        whatsAppUrl: recipient ? `https://wa.me/${recipient}?text=${encodeURIComponent(message)}` : null,
        expiresAt: saved.expiresAt,
        returnOffer: buildReturnOfferAdminSummary({ booking, record: saved, correspondingReturnBooked, journeyCompletedAt, now }),
      },
      200,
      origin,
    );
  }

  const delivered = await deliverClaimedReturnOfferEmail({
    env,
    booking,
    record,
    journeyCompletedAt,
    candidates,
    now,
    config,
    planner: "manual",
  });

  const sentRecord = await getReturnOfferByPaymentReference(store, paymentReference);
  const returnOffer = buildReturnOfferAdminSummary({
    booking,
    record: sentRecord,
    correspondingReturnBooked,
    journeyCompletedAt,
    now,
  });

  if (delivered !== "sent") {
    return jsonResponse(
      {
        ok: false,
        error:
          delivered === "error"
            ? "The offer email could not be sent. Try again."
            : "The offer was not sent.",
        reason: delivered,
        returnOffer,
      },
      delivered === "error" ? 502 : 409,
      origin,
    );
  }

  return jsonResponse(
    {
      ok: true,
      paymentReference,
      customerEmail: record.customerEmail,
      sentAt: sentRecord?.emailSentAt,
      returnOffer,
    },
    200,
    origin,
  );
}
