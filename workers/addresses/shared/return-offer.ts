/**
 * Customer Loyalty Discount — the personalised 5% offer sent after a paid booking, for any ONE future
 * airport transfer (owner, 21 Dec 2026; see shared/loyalty-offer.ts). It began as a "return journey
 * offer", hence the names, which are kept so links and records already issued still work.
 * Not the existing same-order return-journey 5%.
 */

import rawConfig from "./return-offer-config.json";
import { loyaltyOfferExpiry } from "./loyalty-offer";
import {
  matchServedAirportCode,
  type ServedAirportCode,
} from "./served-airports";

export type ReturnOfferStatus =
  | "NOT_ELIGIBLE"
  | "ELIGIBLE"
  | "SCHEDULED"
  | "SENT"
  | "REDEEMED"
  | "CANCELLED"
  | "EXPIRED";

export type ReturnOfferDirection = "local_to_airport" | "airport_to_local";

export type ReturnOfferConfig = {
  /**
   * Owner pause (Oct 2026): when true the hourly job sends no automatic
   * Return Journey Offer emails and schedules nothing new. Offers already
   * sent stay valid. Before un-pausing, check how many recent bookings would
   * become due at once (the job looks back 90 days).
   */
  automaticEmailsPaused: boolean;
  discountRate: number;
  localToAirportOfferDelayHours: number;
  lastMinuteLocalOfferDelayHours: number;
  localToAirportMinLeadHours: number;
  airportToLocalOfferDelayHoursAfterCompletion: number;
  assumedAirportToLocalDurationMinutes: number;
};

function asPositiveNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const raw = rawConfig as Record<string, unknown>;

export const RETURN_OFFER_CONFIG: ReturnOfferConfig = {
  automaticEmailsPaused: raw.automaticEmailsPaused === true,
  discountRate: asPositiveNumber(raw.discountRate, 0.05),
  localToAirportOfferDelayHours: asPositiveNumber(raw.localToAirportOfferDelayHours, 48),
  lastMinuteLocalOfferDelayHours: asPositiveNumber(raw.lastMinuteLocalOfferDelayHours, 12),
  localToAirportMinLeadHours: asPositiveNumber(raw.localToAirportMinLeadHours, 48),
  airportToLocalOfferDelayHoursAfterCompletion: asPositiveNumber(
    raw.airportToLocalOfferDelayHoursAfterCompletion,
    24,
  ),
  assumedAirportToLocalDurationMinutes: asPositiveNumber(
    raw.assumedAirportToLocalDurationMinutes,
    120,
  ),
};

export function resolveReturnOfferConfig(
  env?: {
    RETURN_OFFER_LOCAL_TO_AIRPORT_DELAY_HOURS?: string;
    RETURN_OFFER_LAST_MINUTE_LOCAL_DELAY_HOURS?: string;
    RETURN_OFFER_AIRPORT_TO_LOCAL_DELAY_HOURS?: string;
  },
): ReturnOfferConfig {
  return {
    ...RETURN_OFFER_CONFIG,
    localToAirportOfferDelayHours: asPositiveNumber(
      env?.RETURN_OFFER_LOCAL_TO_AIRPORT_DELAY_HOURS,
      RETURN_OFFER_CONFIG.localToAirportOfferDelayHours,
    ),
    lastMinuteLocalOfferDelayHours: asPositiveNumber(
      env?.RETURN_OFFER_LAST_MINUTE_LOCAL_DELAY_HOURS,
      RETURN_OFFER_CONFIG.lastMinuteLocalOfferDelayHours,
    ),
    airportToLocalOfferDelayHoursAfterCompletion: asPositiveNumber(
      env?.RETURN_OFFER_AIRPORT_TO_LOCAL_DELAY_HOURS,
      RETURN_OFFER_CONFIG.airportToLocalOfferDelayHoursAfterCompletion,
    ),
  };
}

export type ReturnOfferBookingSnapshot = {
  paymentReference: string;
  customerEmail?: string;
  customerName?: string;
  pickupLabel: string;
  dropoffLabel: string;
  returnJourney?: boolean;
  returnDate?: string;
  returnTime?: string;
  airportCode?: string;
  isFromAirport?: boolean;
  isAirportTrip?: boolean;
  status?: string;
  operationalStatus?: string;
  paymentStatus?: string;
  createdAt: string;
  tripDate: string;
  tripTime: string;
  journeyDuration?: string;
  isRefundTest?: boolean;
  isAmendmentTestFixture?: boolean;
  /** "bespoke" = manually priced quotation — never offered an airport return discount. */
  bookingType?: "bespoke";
};

export type ReturnOfferRecord = {
  id: string;
  originalPaymentReference: string;
  customerEmail: string;
  customerName: string;
  /** The original journey, for the owner's record only. Never limits what the customer can book. */
  direction?: ReturnOfferDirection;
  airportCode?: ServedAirportCode;
  airportName?: string;
  originalPickupLabel: string;
  originalDropoffLabel: string;
  tokenHash: string;
  /**
   * Hashes of further links to this same offer (the owner can copy it for WhatsApp as well as email).
   * Every link opens one offer, so it can still only be used once.
   */
  extraTokenHashes?: string[];
  /** When the offer was first issued, by email or WhatsApp. Older records: emailSentAt. */
  issuedAt?: string;
  /** When the owner last copied the offer for WhatsApp. */
  whatsAppPreparedAt?: string;
  status: ReturnOfferStatus;
  ineligibleReason?: string;
  scheduledAt?: string;
  emailSentAt?: string;
  sendClaimId?: string;
  sendClaimedAt?: string;
  redeemedAt?: string;
  returnBookingPaymentReference?: string;
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
};

/** What the offer page is told. No address or contact detail: the customer enters their own journey. */
export type ReturnOfferPublicSnapshot = {
  discountPercentLabel: string;
  expiresAt?: string;
};

export type ReturnOfferEligibilityResult = {
  eligible: boolean;
  reason: string;
  direction?: ReturnOfferDirection;
  airportCode?: ServedAirportCode;
};

const AIRPORT_NAMES: Record<ServedAirportCode, string> = {
  BFS: "Belfast International Airport",
  BHD: "Belfast City Airport",
  DUB: "Dublin Airport",
  LDY: "City of Derry Airport",
};

export function airportDisplayName(code: ServedAirportCode): string {
  return AIRPORT_NAMES[code];
}

export function formatReturnOfferPercent(
  rate: number = RETURN_OFFER_CONFIG.discountRate,
): string {
  const pct = Math.round(Number(rate) * 100);
  return Number.isFinite(pct) && pct > 0 ? `${pct}%` : "5%";
}

function roundGbp(amount: number): number {
  return Math.round(Number(amount) * 100) / 100;
}

export function applyReturnOfferSaving(
  journeyFareGbp: number,
  rate: number = RETURN_OFFER_CONFIG.discountRate,
): { savingGbp: number; fareAfterGbp: number } {
  const fare = roundGbp(Math.max(0, Number(journeyFareGbp) || 0));
  const safeRate = Number(rate);
  if (!Number.isFinite(fare) || fare <= 0 || !(safeRate > 0 && safeRate < 1)) {
    return { savingGbp: 0, fareAfterGbp: fare };
  }
  const savingGbp = roundGbp(fare * safeRate);
  return { savingGbp, fareAfterGbp: roundGbp(Math.max(0, fare - savingGbp)) };
}

export function normalizeJourneyLabel(label: string): string {
  return String(label ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function labelsLookLikeReverse(
  originalPickup: string,
  originalDropoff: string,
  candidatePickup: string,
  candidateDropoff: string,
): boolean {
  const aPick = normalizeJourneyLabel(originalPickup);
  const aDrop = normalizeJourneyLabel(originalDropoff);
  const bPick = normalizeJourneyLabel(candidatePickup);
  const bDrop = normalizeJourneyLabel(normalizeJourneyLabel(candidateDropoff) ? candidateDropoff : "");
  if (!aPick || !aDrop || !bPick || !bDrop) return false;
  const pickupMatchesDrop =
    bPick.includes(aDrop) || aDrop.includes(bPick) || bPick === aDrop;
  const dropMatchesPickup =
    bDrop.includes(aPick) || aPick.includes(bDrop) || bDrop === aPick;
  return pickupMatchesDrop && dropMatchesPickup;
}

export function detectReturnOfferAirport(booking: {
  pickupLabel?: string;
  dropoffLabel?: string;
  airportCode?: string;
}): ServedAirportCode | null {
  const fromCode = matchServedAirportCode(booking.airportCode ?? "");
  if (fromCode) return fromCode;
  return (
    matchServedAirportCode(booking.pickupLabel ?? "") ||
    matchServedAirportCode(booking.dropoffLabel ?? "")
  );
}

export function resolveReturnOfferDirection(booking: {
  pickupLabel?: string;
  dropoffLabel?: string;
  isFromAirport?: boolean;
  airportCode?: string;
}): ReturnOfferDirection | null {
  const airport = detectReturnOfferAirport(booking);
  if (!airport) return null;
  const pickupAirport = matchServedAirportCode(booking.pickupLabel ?? "");
  const dropoffAirport = matchServedAirportCode(booking.dropoffLabel ?? "");
  if (booking.isFromAirport === true || (pickupAirport && !dropoffAirport)) {
    return "airport_to_local";
  }
  if (booking.isFromAirport === false || (dropoffAirport && !pickupAirport)) {
    return "local_to_airport";
  }
  if (pickupAirport && !dropoffAirport) return "airport_to_local";
  if (dropoffAirport && !pickupAirport) return "local_to_airport";
  return "local_to_airport";
}

function isInvalidatingMoneyStatus(status?: string): boolean {
  const value = String(status ?? "").toLowerCase();
  return (
    value === "cancelled" ||
    value === "refunded" ||
    value === "fully_refunded"
  );
}

export function isEligibleForReturnOffer(
  booking: ReturnOfferBookingSnapshot,
  options?: {
    offerAlreadySent?: boolean;
    correspondingReturnBooked?: boolean;
    now?: Date;
  },
): ReturnOfferEligibilityResult {
  if (booking.bookingType === "bespoke") {
    return { eligible: false, reason: "bespoke_quotation" };
  }
  if (booking.isRefundTest || booking.isAmendmentTestFixture) {
    return { eligible: false, reason: "operational_test" };
  }
  if (booking.returnJourney === true || booking.returnDate?.trim() || booking.returnTime?.trim()) {
    return { eligible: false, reason: "return_already_included" };
  }
  // Airport collections are offered a return on an ASSUMED finish time, so a journey that never
  // happened must be ruled out here, not only by its missing completion.
  if (booking.operationalStatus === "unsuccessful_pickup") {
    return { eligible: false, reason: "unsuccessful_pickup" };
  }
  if (isInvalidatingMoneyStatus(booking.status) || booking.operationalStatus === "cancelled") {
    return { eligible: false, reason: "cancelled_or_refunded" };
  }
  if (booking.paymentStatus === "fully_refunded") {
    return { eligible: false, reason: "cancelled_or_refunded" };
  }
  const email = String(booking.customerEmail ?? "").trim();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { eligible: false, reason: "missing_email" };
  }
  const airportCode = detectReturnOfferAirport(booking);
  if (!airportCode) {
    return { eligible: false, reason: "not_airport_transfer" };
  }
  const direction = resolveReturnOfferDirection({
    pickupLabel: booking.pickupLabel,
    dropoffLabel: booking.dropoffLabel,
    isFromAirport: booking.isFromAirport,
    airportCode,
  });
  if (!direction) {
    return { eligible: false, reason: "not_airport_transfer" };
  }
  if (options?.offerAlreadySent) {
    return { eligible: false, reason: "offer_already_sent", direction, airportCode };
  }
  if (options?.correspondingReturnBooked) {
    return { eligible: false, reason: "corresponding_return_booked", direction, airportCode };
  }
  return { eligible: true, reason: "eligible", direction, airportCode };
}

export function hasCorrespondingReturnBooking(
  original: Pick<ReturnOfferBookingSnapshot, "pickupLabel" | "dropoffLabel" | "customerEmail" | "paymentReference">,
  candidates: Array<Pick<ReturnOfferBookingSnapshot, "pickupLabel" | "dropoffLabel" | "customerEmail" | "paymentReference" | "status" | "returnJourney">>,
): boolean {
  const email = normalizeJourneyLabel(original.customerEmail ?? "");
  if (!email) return false;
  return candidates.some((candidate) => {
    if (candidate.paymentReference === original.paymentReference) return false;
    if (isInvalidatingMoneyStatus(candidate.status)) return false;
    if (normalizeJourneyLabel(candidate.customerEmail ?? "") !== email) return false;
    return labelsLookLikeReverse(
      original.pickupLabel,
      original.dropoffLabel,
      candidate.pickupLabel,
      candidate.dropoffLabel,
    );
  });
}

export function parseBookingDateTime(tripDate: string, tripTime: string): Date | null {
  const date = String(tripDate ?? "").trim();
  const time = String(tripTime ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const hhmm = time.length >= 5 ? time.slice(0, 5) : "";
  if (!/^\d{2}:\d{2}$/.test(hhmm)) return null;
  const parsed = new Date(`${date}T${hhmm}:00`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseDurationMinutes(label?: string): number | null {
  const raw = String(label ?? "");
  const hourMatch = raw.match(/(\d+(?:\.\d+)?)\s*h/i);
  const minMatch = raw.match(/(\d+)\s*m/i);
  let minutes = 0;
  if (hourMatch) minutes += Number(hourMatch[1]) * 60;
  if (minMatch) minutes += Number(minMatch[1]);
  return minutes > 0 ? minutes : null;
}

export function resolveAirportToLocalCompletionAt(
  booking: ReturnOfferBookingSnapshot,
  journeyCompletedAt?: string | null,
  config: ReturnOfferConfig = RETURN_OFFER_CONFIG,
): Date | null {
  if (journeyCompletedAt?.trim()) {
    const completed = new Date(journeyCompletedAt);
    if (!Number.isNaN(completed.getTime())) return completed;
  }
  const pickupAt = parseBookingDateTime(booking.tripDate, booking.tripTime);
  if (!pickupAt) return null;
  const duration =
    parseDurationMinutes(booking.journeyDuration) ??
    config.assumedAirportToLocalDurationMinutes;
  return new Date(pickupAt.getTime() + duration * 60_000);
}

export type ReturnOfferScheduleResult = {
  scheduledAt: string | null;
  reason: string;
};

export function resolveReturnOfferSchedule(
  booking: ReturnOfferBookingSnapshot,
  input: {
    direction: ReturnOfferDirection;
    now?: Date;
    journeyCompletedAt?: string | null;
    config?: ReturnOfferConfig;
  },
): ReturnOfferScheduleResult {
  const config = input.config ?? RETURN_OFFER_CONFIG;
  const now = input.now ?? new Date();
  const createdAt = new Date(booking.createdAt);
  if (Number.isNaN(createdAt.getTime())) {
    return { scheduledAt: null, reason: "invalid_created_at" };
  }

  if (input.direction === "airport_to_local") {
    const completedAt = resolveAirportToLocalCompletionAt(
      booking,
      input.journeyCompletedAt,
      config,
    );
    if (!completedAt) {
      return { scheduledAt: null, reason: "awaiting_completion" };
    }
    if (now.getTime() < completedAt.getTime()) {
      return { scheduledAt: null, reason: "awaiting_completion" };
    }
    const scheduled = new Date(
      completedAt.getTime() +
        config.airportToLocalOfferDelayHoursAfterCompletion * 60 * 60 * 1000,
    );
    return { scheduledAt: scheduled.toISOString(), reason: "after_completion" };
  }

  const tripAt = parseBookingDateTime(booking.tripDate, booking.tripTime);
  if (!tripAt) {
    return { scheduledAt: null, reason: "invalid_trip_datetime" };
  }
  if (tripAt.getTime() <= now.getTime()) {
    return { scheduledAt: null, reason: "outbound_already_passed" };
  }

  const defaultDelayMs = config.localToAirportOfferDelayHours * 60 * 60 * 1000;
  const lastMinuteDelayMs = config.lastMinuteLocalOfferDelayHours * 60 * 60 * 1000;
  const minLeadMs = config.localToAirportMinLeadHours * 60 * 60 * 1000;
  const defaultSendAt = new Date(createdAt.getTime() + defaultDelayMs);
  const lastMinuteSendAt = new Date(createdAt.getTime() + lastMinuteDelayMs);

  if (tripAt.getTime() - defaultSendAt.getTime() >= minLeadMs) {
    return { scheduledAt: defaultSendAt.toISOString(), reason: "standard_local_delay" };
  }
  if (lastMinuteSendAt.getTime() < tripAt.getTime()) {
    return { scheduledAt: lastMinuteSendAt.toISOString(), reason: "last_minute_local_delay" };
  }
  return { scheduledAt: null, reason: "too_close_to_outbound" };
}

export function generateReturnOfferToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function normalizeReturnOfferToken(token: string): string {
  return String(token ?? "").trim().toLowerCase();
}

export async function hashReturnOfferToken(token: string): Promise<string> {
  const normalized = normalizeReturnOfferToken(token);
  const encoded = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function returnOfferTokenKey(tokenHash: string): string {
  return `return-offer:token:${tokenHash.trim()}`;
}

export function returnOfferBookingKey(paymentReference: string): string {
  return `return-offer:booking:${paymentReference.trim()}`;
}

export function returnOfferOpenIndexKey(): string {
  return "return-offer:open-index";
}

export function buildReturnOfferPublicSnapshot(
  record: Pick<ReturnOfferRecord, "expiresAt" | "issuedAt" | "emailSentAt">,
): ReturnOfferPublicSnapshot {
  const expiresAt = returnOfferExpiresAt(record);
  return { discountPercentLabel: formatReturnOfferPercent(), ...(expiresAt ? { expiresAt } : {}) };
}

export function buildReturnOfferCustomerUrl(
  siteOrigin: string,
  token: string,
): string {
  const origin = siteOrigin.replace(/\/$/, "");
  return `${origin}/book?returnOffer=${encodeURIComponent(normalizeReturnOfferToken(token))}`;
}

export function firstNameFromCustomerName(name: string): string {
  const first = String(name ?? "").trim().split(/\s+/)[0] ?? "";
  return first || "there";
}

export function isReturnOfferAirportJourney(pickupLabel: string, dropoffLabel: string): boolean {
  return Boolean(
    matchServedAirportCode(pickupLabel) || matchServedAirportCode(dropoffLabel),
  );
}

/** Longer than the 12-month validity, so an unused offer can never vanish before it expires. */
export const RETURN_OFFER_TTL_SECONDS = 60 * 60 * 24 * 400;
export const RETURN_OFFER_CLAIM_MS = 30 * 60 * 1000;

export function generateReturnOfferId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function paidBookingToReturnOfferSnapshot(booking: {
  paymentReference: string;
  customerEmail?: string;
  customerName?: string;
  pickupLabel?: string;
  dropoffLabel?: string;
  returnJourney?: boolean;
  returnDate?: string;
  returnTime?: string;
  airportCode?: string;
  isFromAirport?: boolean;
  isAirportTrip?: boolean;
  status?: string;
  operationalStatus?: string;
  paymentStatus?: string;
  createdAt: string;
  tripDate?: string;
  tripTime?: string;
  journeyDuration?: string;
  isRefundTest?: boolean;
  isAmendmentTestFixture?: boolean;
  bookingType?: "bespoke";
}): ReturnOfferBookingSnapshot {
  return {
    paymentReference: booking.paymentReference,
    customerEmail: booking.customerEmail,
    customerName: booking.customerName,
    pickupLabel: booking.pickupLabel ?? "",
    dropoffLabel: booking.dropoffLabel ?? "",
    returnJourney: booking.returnJourney,
    returnDate: booking.returnDate,
    returnTime: booking.returnTime,
    airportCode: booking.airportCode,
    isFromAirport: booking.isFromAirport,
    isAirportTrip: booking.isAirportTrip,
    status: booking.status,
    operationalStatus: booking.operationalStatus,
    paymentStatus: booking.paymentStatus,
    createdAt: booking.createdAt,
    tripDate: booking.tripDate ?? "",
    tripTime: booking.tripTime ?? "",
    journeyDuration: booking.journeyDuration,
    isRefundTest: booking.isRefundTest,
    isAmendmentTestFixture: booking.isAmendmentTestFixture,
    ...(booking.bookingType === "bespoke" ? { bookingType: "bespoke" as const } : {}),
  };
}

export function returnOfferIneligibleReasonLabel(reason: string): string {
  switch (reason) {
    case "return_already_included":
      return "Automatic offer skipped: return already included";
    case "corresponding_return_booked":
      return "Automatic offer skipped: return booked separately";
    case "cancelled_or_refunded":
      return "Booking cancelled or refunded";
    case "unsuccessful_pickup":
      return "Unsuccessful pickup: no offer is sent";
    case "missing_email":
      return "No valid customer email";
    case "not_airport_transfer":
      return "Not a supported airport transfer";
    case "offer_already_sent":
      return "Offer already sent";
    case "offer_already_redeemed":
      return "Offer already redeemed";
    case "not_paid":
      return "Booking is not a paid airport transfer";
    case "manual_send":
      return "";
    case "operational_test":
      return "Operational test booking";
    case "bespoke_quotation":
      return "Manually priced Event / Business Class booking";
    case "awaiting_completion":
      return "Waiting for the journey to complete";
    case "too_close_to_outbound":
      return "Too close to the outbound journey";
    case "outbound_already_passed":
      return "Outbound journey already passed";
    case "invalid_trip_datetime":
      return "Outbound date or time is missing";
    case "eligible":
      return "";
    default:
      return reason.replace(/_/g, " ");
  }
}

/**
 * When an issued offer ends: 12 months from issue. Offers sent before 21 Dec 2026 were stored with a
 * 30-day end date; they get the same 12 months from the day they were sent.
 */
export function returnOfferExpiresAt(
  record: Pick<ReturnOfferRecord, "expiresAt" | "issuedAt" | "emailSentAt">,
): string | undefined {
  const issued = record.issuedAt?.trim() || record.emailSentAt?.trim();
  const twelveMonths = issued && !Number.isNaN(Date.parse(issued)) ? loyaltyOfferExpiry(issued) : undefined;
  const stored = record.expiresAt?.trim();
  if (!stored || Number.isNaN(Date.parse(stored))) return twelveMonths;
  if (!twelveMonths) return stored;
  return Date.parse(stored) >= Date.parse(twelveMonths) ? stored : twelveMonths;
}

export function isReturnOfferExpired(
  record: Pick<ReturnOfferRecord, "status" | "expiresAt" | "issuedAt" | "emailSentAt">,
  now = new Date(),
): boolean {
  if (record.status === "EXPIRED") return true;
  const expires = returnOfferExpiresAt(record);
  return Boolean(expires) && Date.parse(expires!) <= now.getTime();
}

export function evaluateReturnOfferAccess(
  record: ReturnOfferRecord | null,
  now = new Date(),
): { ok: boolean; reason: string } {
  if (!record) return { ok: false, reason: "invalid_token" };
  if (record.status === "REDEEMED") return { ok: false, reason: "redeemed" };
  if (record.status === "CANCELLED" || record.status === "NOT_ELIGIBLE") {
    return { ok: false, reason: "not_available" };
  }
  if (isReturnOfferExpired(record, now)) return { ok: false, reason: "expired" };
  if (record.status !== "SENT") return { ok: false, reason: "not_available" };
  return { ok: true, reason: "ok" };
}

export function shouldApplyReturnOfferDiscount(input: {
  tokenValid: boolean;
  pickupLabel: string;
  dropoffLabel: string;
  returnJourney?: boolean;
}): boolean {
  if (!input.tokenValid) return false;
  if (input.returnJourney) return false;
  return isReturnOfferAirportJourney(input.pickupLabel, input.dropoffLabel);
}

export type ReturnOfferProcessPlan = {
  eligible: boolean;
  reason: string;
  direction?: ReturnOfferDirection;
  airportCode?: ServedAirportCode;
  status: ReturnOfferStatus;
  scheduledAt?: string;
  shouldSend: boolean;
};

export function planReturnOfferProcessing(input: {
  booking: ReturnOfferBookingSnapshot;
  existing?: Pick<ReturnOfferRecord, "status" | "emailSentAt"> | null;
  correspondingReturnBooked: boolean;
  journeyCompletedAt?: string | null;
  now?: Date;
  config?: ReturnOfferConfig;
}): ReturnOfferProcessPlan {
  const now = input.now ?? new Date();
  const alreadySent =
    input.existing?.status === "SENT" ||
    input.existing?.status === "REDEEMED" ||
    Boolean(input.existing?.emailSentAt);

  if (input.existing?.status === "REDEEMED") {
    return {
      eligible: false,
      reason: "offer_already_sent",
      status: "REDEEMED",
      shouldSend: false,
    };
  }

  const eligibility = isEligibleForReturnOffer(input.booking, {
    offerAlreadySent: alreadySent,
    correspondingReturnBooked: input.correspondingReturnBooked,
    now,
  });

  if (!eligibility.eligible) {
    const status: ReturnOfferStatus = alreadySent
      ? "SENT"
      : eligibility.reason === "cancelled_or_refunded" ||
          eligibility.reason === "corresponding_return_booked"
        ? "CANCELLED"
        : "NOT_ELIGIBLE";
    return {
      eligible: false,
      reason: eligibility.reason,
      direction: eligibility.direction,
      airportCode: eligibility.airportCode,
      status,
      shouldSend: false,
    };
  }

  const schedule = resolveReturnOfferSchedule(input.booking, {
    direction: eligibility.direction!,
    now,
    journeyCompletedAt: input.journeyCompletedAt,
    config: input.config,
  });

  if (!schedule.scheduledAt) {
    const status: ReturnOfferStatus =
      schedule.reason === "awaiting_completion" ? "ELIGIBLE" : "NOT_ELIGIBLE";
    return {
      eligible: schedule.reason === "awaiting_completion",
      reason: schedule.reason,
      direction: eligibility.direction,
      airportCode: eligibility.airportCode,
      status,
      shouldSend: false,
    };
  }

  const due = new Date(schedule.scheduledAt).getTime() <= now.getTime();
  return {
    eligible: true,
    reason: schedule.reason,
    direction: eligibility.direction,
    airportCode: eligibility.airportCode,
    status: "SCHEDULED",
    scheduledAt: schedule.scheduledAt,
    shouldSend: due && !alreadySent,
  };
}

function hasActualJourneyCompletion(
  journeyCompletedAt?: string | null,
  now = new Date(),
): boolean {
  const raw = journeyCompletedAt?.trim();
  if (!raw) return false;
  const completedMs = Date.parse(raw);
  return Number.isFinite(completedMs) && completedMs <= now.getTime();
}

/**
 * Manual owner send only. Prefer a real tracking completion timestamp, then
 * the paid-booking outbound/return completion fields written by PR #459.
 * Automatic scheduling still uses tracking-only resolveJourneyCompletedAt.
 */
export function pickManualJourneyCompletedAt(input: {
  trackingCompletedAt?: string | null;
  outboundCompletedAt?: string | null;
  returnCompletedAt?: string | null;
}): string | null {
  for (const value of [
    input.trackingCompletedAt,
    input.outboundCompletedAt,
    input.returnCompletedAt,
  ]) {
    const raw = value?.trim();
    if (raw && Number.isFinite(Date.parse(raw))) return raw;
  }
  return null;
}

/**
 * Who the owner can thank with an offer (21 Dec 2026): any paid customer whose journey is completed,
 * including those who booked a return or a journey without an airport. The NEW journey is what must be
 * an airport transfer. Email needs an email address; WhatsApp does not.
 */
export function isEligibleForLoyaltyOffer(
  booking: ReturnOfferBookingSnapshot,
  channel: LoyaltyOfferChannel = "email",
): ReturnOfferEligibilityResult {
  if (booking.bookingType === "bespoke") return { eligible: false, reason: "bespoke_quotation" };
  if (booking.isRefundTest || booking.isAmendmentTestFixture) return { eligible: false, reason: "operational_test" };
  if (booking.operationalStatus === "unsuccessful_pickup") return { eligible: false, reason: "unsuccessful_pickup" };
  if (
    isInvalidatingMoneyStatus(booking.status) ||
    booking.operationalStatus === "cancelled" ||
    booking.paymentStatus === "fully_refunded"
  ) {
    return { eligible: false, reason: "cancelled_or_refunded" };
  }
  const email = String(booking.customerEmail ?? "").trim();
  if (channel === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { eligible: false, reason: "missing_email" };
  }
  const airportCode = detectReturnOfferAirport(booking) ?? undefined;
  const direction = airportCode
    ? resolveReturnOfferDirection({ ...booking, airportCode }) ?? undefined
    : undefined;
  return { eligible: true, reason: "eligible", direction, airportCode };
}

export type LoyaltyOfferChannel = "email" | "whatsapp";

/**
 * Owner "send the 5% offer" planner. Same safety as automatic offers (paid, not cancelled, not a test),
 * but only after a journey is actually completed, and with no waiting time. One booking gives one offer:
 * once issued, a second email is refused; WhatsApp can always copy another link to the SAME offer.
 */
export function planManualReturnOfferSend(input: {
  booking: ReturnOfferBookingSnapshot;
  existing?: Pick<ReturnOfferRecord, "status" | "emailSentAt"> | null;
  /** No longer blocks the owner's offer: it is for any future transfer, not the journey back. */
  correspondingReturnBooked?: boolean;
  journeyCompletedAt?: string | null;
  now?: Date;
  config?: ReturnOfferConfig;
  channel?: LoyaltyOfferChannel;
}): ReturnOfferProcessPlan {
  const now = input.now ?? new Date();
  const channel = input.channel ?? "email";
  if (input.existing?.status === "REDEEMED") {
    return { eligible: false, reason: "offer_already_redeemed", status: "REDEEMED", shouldSend: false };
  }
  const emailed = Boolean(input.existing?.emailSentAt);
  const issued = emailed || input.existing?.status === "SENT";
  if (channel === "email" && emailed) {
    return { eligible: false, reason: "offer_already_sent", status: "SENT", shouldSend: false };
  }
  const paidStatus = String(input.booking.paymentStatus ?? "").toLowerCase();
  if (paidStatus && paidStatus !== "paid" && paidStatus !== "partially_refunded") {
    return { eligible: false, reason: "not_paid", status: "NOT_ELIGIBLE", shouldSend: false };
  }
  const eligibility = isEligibleForLoyaltyOffer(input.booking, channel);
  const base = { direction: eligibility.direction, airportCode: eligibility.airportCode };
  if (!eligibility.eligible) {
    return {
      ...base,
      eligible: false,
      reason: eligibility.reason,
      status: issued ? "SENT" : eligibility.reason === "cancelled_or_refunded" ? "CANCELLED" : "NOT_ELIGIBLE",
      shouldSend: false,
    };
  }
  // An offer already issued (automatically, before the journey) can be copied for WhatsApp at any time.
  if (!issued && !hasActualJourneyCompletion(input.journeyCompletedAt, now)) {
    return { ...base, eligible: true, reason: "awaiting_completion", status: "ELIGIBLE", shouldSend: false };
  }
  return { ...base, eligible: true, reason: "manual_send", status: issued ? "SENT" : "ELIGIBLE", shouldSend: true };
}

export type OwnerManualReturnOfferUi = {
  showAction: boolean;
  alreadySent: boolean;
  missingEmail: boolean;
  enabled: boolean;
  label: string;
  /** The offer message can be prepared for WhatsApp. */
  whatsAppEnabled: boolean;
  explanation?: string;
};

/**
 * Owner-dashboard buttons for the 5% loyalty offer, shown on a completed journey. The email goes once per
 * booking; the WhatsApp message can be copied again until the offer is used.
 */
export function ownerManualReturnOfferUi(input: {
  displayedLegCompleted: boolean;
  cancelledOrRefunded: boolean;
  customerEmail?: string | null;
  offerStatus?: string | null;
  offerSentAt?: string | null;
}): OwnerManualReturnOfferUi {
  const status = String(input.offerStatus || "").toUpperCase();
  const alreadySent = status === "SENT" || status === "REDEEMED" || Boolean(input.offerSentAt?.trim());
  const email = String(input.customerEmail ?? "").trim();
  const missingEmail = !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  const showAction = Boolean(input.displayedLegCompleted) && !input.cancelledOrRefunded;
  const ui = (enabled: boolean, label: string, whatsAppEnabled: boolean, explanation?: string): OwnerManualReturnOfferUi => ({
    showAction,
    alreadySent,
    missingEmail,
    enabled,
    label,
    whatsAppEnabled,
    ...(explanation ? { explanation } : {}),
  });
  const emailLabel = "Email 5% loyalty offer";
  if (!showAction) return ui(false, emailLabel, false);
  if (status === "REDEEMED") return ui(false, "5% loyalty offer used", false, "This offer has been used. Their next completed booking can earn another.");
  if (input.offerSentAt?.trim()) {
    return ui(false, "5% loyalty offer emailed", true, "Already emailed. You can still copy the same offer for WhatsApp; it can only be used once.");
  }
  if (missingEmail) return ui(false, emailLabel, true, "No email address on this booking. Use WhatsApp instead.");
  return ui(true, emailLabel, true);
}

export function buildReturnOfferAdminSummary(input: {
  booking: ReturnOfferBookingSnapshot;
  record?: ReturnOfferRecord | null;
  correspondingReturnBooked?: boolean;
  journeyCompletedAt?: string | null;
  now?: Date;
}): {
  eligible: boolean;
  reason: string;
  status: ReturnOfferStatus;
  scheduledAt?: string;
  sentAt?: string;
  expiresAt?: string;
  whatsAppPreparedAt?: string;
  redeemed: boolean;
  returnBookingPaymentReference?: string;
  canSendNow?: boolean;
  sendBlockedReason?: string;
} {
  const manual = planManualReturnOfferSend({
    booking: input.booking,
    existing: input.record,
    correspondingReturnBooked: Boolean(input.correspondingReturnBooked),
    journeyCompletedAt: input.journeyCompletedAt,
    now: input.now,
  });
  const record = input.record;
  if (record) {
    return {
      eligible: record.status !== "NOT_ELIGIBLE" && record.status !== "CANCELLED",
      reason: returnOfferIneligibleReasonLabel(record.ineligibleReason || ""),
      status: record.status,
      scheduledAt: record.scheduledAt,
      sentAt: record.emailSentAt,
      expiresAt: record.status === "SENT" ? returnOfferExpiresAt(record) : undefined,
      whatsAppPreparedAt: record.whatsAppPreparedAt,
      redeemed: record.status === "REDEEMED",
      returnBookingPaymentReference: record.returnBookingPaymentReference,
      canSendNow: manual.shouldSend,
      sendBlockedReason: manual.shouldSend
        ? undefined
        : returnOfferIneligibleReasonLabel(manual.reason),
    };
  }
  const plan = planReturnOfferProcessing({
    booking: input.booking,
    correspondingReturnBooked: Boolean(input.correspondingReturnBooked),
    now: input.now,
  });
  return {
    eligible: plan.eligible,
    reason: returnOfferIneligibleReasonLabel(plan.reason),
    status: plan.status,
    scheduledAt: plan.scheduledAt,
    redeemed: false,
    canSendNow: manual.shouldSend,
    sendBlockedReason: manual.shouldSend
      ? undefined
      : returnOfferIneligibleReasonLabel(manual.reason),
  };
}
