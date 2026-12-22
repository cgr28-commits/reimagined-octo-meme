import { normalizeOwnerMorningStartTime, setOwnerMorningStart } from "../../shared/owner-morning-start";
import type { SaveQuoteSettings } from "../../shared/save-quote-settings";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import {
  DEFAULT_MINIBUS_MINIMUM_BOOKING_NOTICE_HOURS,
  MINIMUM_BOOKING_NOTICE_HOURS,
  MINIMUM_SHORT_NOTICE_LEAD_HOURS,
  normalizeMinimumBookingNoticeHours,
  normalizeMinibusMinimumBookingNoticeHours,
  normalizeMinimumShortNoticeLeadHours,
  normalizeShortNoticeConfirmationWindowHours,
  SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS,
} from "../../shared/booking-notice";

const WORKER_BASE = resolveWorkerBaseUrl();

function currentSiteOrigin(): string {
  if (typeof window !== "undefined" && window.location?.origin) {
    return window.location.origin.replace(/\/$/, "");
  }
  return "";
}

export type ShortNoticeBookingSummary = {
  reference: string;
  paymentToken: string;
  status: string;
  amount: number;
  amountLabel: string;
  materialFingerprint: string;
  minimumNoticeHoursApplied?: number;
  automaticBookingsAvailableFromApplied?: string | null;
  unavailablePeriodIdApplied?: string | null;
  underMinimumNotice?: boolean;
  shortNoticeRequestedAt?: string;
  shortNoticeExpiresAt?: string;
  expiryReason?: "response_window" | "payment_window";
  responseExpiredAt?: string;
  holdReasons?: string[];
  history?: Array<{ type: string; at: string }>;
  declineEmailSentAt?: string;
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
  approvedAmount?: number;
  paymentExpiresAt?: string;
  declinedAt?: string;
  paymentLinkEmailSentAt?: string;
  paymentLinkEmailPayUrl?: string;
  cardHold?: {
    amount: number;
    authorisedAt?: string;
    capturedAt?: string;
    releasedAt?: string;
    lastError?: string;
  };
  originalRequestedDate?: string;
  originalRequestedTime?: string;
  offeredDate?: string;
  offeredTime?: string;
  offeredAt?: string;
  offeredNote?: string;
  acceptToken?: string;
  alternativeTimeEmailSentAt?: string;
  alternativeTimeEmailAcceptUrl?: string;
  acceptedAlternativeAt?: string;
  customerResponse?: "accepted" | "declined";
  customerResponseNote?: string;
  customerResponseAt?: string;
  declinedAlternativeAt?: string;
  removedFromDashboardAt?: string;
  removedFromDashboardBy?: "Owner";
  restoredToDashboardAt?: string;
  booking: {
    customerName: string;
    customerEmail: string;
    mobileNumber: string;
    pickupLabel: string;
    dropoffLabel: string;
    tripDate: string;
    tripTime: string;
    returnJourney: boolean;
    returnDate?: string;
    returnTime?: string;
    passengers: number;
    suitcases: number;
    suitcasesExact?: boolean;
    vehicle: string;
    flightNumber?: string;
    returnFlightNumber?: string;
    tripLabel?: string;
    journeyDistance?: string;
    journeyDuration?: string;
    isAirportTrip?: boolean;
    airportCode?: string;
  };
};

export type UnavailablePeriodSummary = {
  id: string;
  startLocal: string;
  endLocal: string;
  note?: string;
  mode?: "request_only" | "no_availability";
  /** Missing stays on the owner diary. "minibus" and "executive" are separate diaries. */
  resource?: "minibus" | "executive";
  createdAt: string;
  updatedAt: string;
};

export type BookingSettings = {
  saveQuote?: SaveQuoteSettings;
  unavailablePeriods: UnavailablePeriodSummary[];
  activeUnavailablePeriods?: UnavailablePeriodSummary[];
  activeCount?: number;
  minimumBookingNoticeHours?: number;
  minibusMinimumBookingNoticeHours?: number;
  minimumShortNoticeLeadHours?: number;
  shortNoticeConfirmationWindowHours?: number;
  customerPaymentWindowMinutes?: number;
  depositCash?: {
    enabled: boolean;
    percent: number;
    minimumGbp: number;
  };
  /** 20% deposit now, balance by card later (pickups 30+ days away). On unless switched off. */
  cardBalanceDeposit?: { enabled: boolean };
  /** When short-notice approvals start each morning, "HH:MM" (default "07:00"). */
  ownerMorningStartTime?: string;
  /** Messages after a completed journey. Tips default off; Google reviews default on; delay defaults to 2 hours. */
  returnOffersEnabledSince?: string | null;
  postJourneyRequests?: {
    tipRequestsEnabled: boolean;
    googleReviewRequestsEnabled: boolean;
    delayHours: number;
    googleReviewUrl: string;
  };
  updatedAt: string;
};

export type PublicShortNoticeSummary = {
  reference: string;
  status: string;
  amount: number;
  amountLabel: string;
  service: string;
  vehicle: string;
  customerName: string;
  pickupLabel: string;
  dropoffLabel: string;
  tripDate: string;
  tripTime: string;
  returnJourney: boolean;
  returnDate?: string;
  returnTime?: string;
  passengers: number;
  suitcases: number;
  suitcasesExact?: boolean;
  flightNumber?: string;
  paymentExpiresAt: string | null;
  expiryReason?: "response_window" | "payment_window" | null;
  payable: boolean;
};

async function parseJson(response: Response): Promise<Record<string, unknown>> {
  return (await response.json().catch(() => ({}))) as Record<string, unknown>;
}

export async function fetchShortNoticeBookings(
  ownerKey: string,
): Promise<ShortNoticeBookingSummary[]> {
  const response = await fetch(`${WORKER_BASE}/owner/short-notice`, {
    headers: {
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    cache: "no-store",
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not load short-notice bookings"));
  }
  return Array.isArray(payload.bookings)
    ? (payload.bookings as ShortNoticeBookingSummary[])
    : [];
}

export async function fetchArchivedShortNoticeBookings(
  ownerKey: string,
): Promise<ShortNoticeBookingSummary[]> {
  const response = await fetch(`${WORKER_BASE}/owner/short-notice/archived`, {
    headers: {
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    cache: "no-store",
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not load archived short-notice bookings"));
  }
  return Array.isArray(payload.bookings)
    ? (payload.bookings as ShortNoticeBookingSummary[])
    : [];
}

export async function removeShortNoticeFromDashboard(
  ownerKey: string,
  reference: string,
): Promise<ShortNoticeBookingSummary> {
  const response = await fetch(`${WORKER_BASE}/owner/short-notice/remove-from-dashboard`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({ reference }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not remove booking from dashboard"));
  }
  return payload.record as ShortNoticeBookingSummary;
}

export async function restoreShortNoticeToDashboard(
  ownerKey: string,
  reference: string,
): Promise<ShortNoticeBookingSummary> {
  const response = await fetch(`${WORKER_BASE}/owner/short-notice/restore-to-dashboard`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({ reference }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not restore booking to dashboard"));
  }
  return payload.record as ShortNoticeBookingSummary;
}

export async function approveShortNoticeBooking(
  ownerKey: string,
  reference: string,
): Promise<{
  record: ShortNoticeBookingSummary;
  payUrl: string;
  whatsappPayUrl: string;
  paymentEmailSent: boolean;
  paymentEmailError?: string;
  /** Stripe card hold outcome: captured (charged + confirmed), capture_failed, not_authorised. */
  cardHold?: string;
  bookingConfirmed?: boolean;
  cardHoldError?: string;
}> {
  const response = await fetch(`${WORKER_BASE}/owner/short-notice/approve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({ reference, siteOrigin: currentSiteOrigin() }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not approve short-notice booking"));
  }
  return {
    record: payload.record as ShortNoticeBookingSummary,
    payUrl: String(payload.payUrl ?? ""),
    whatsappPayUrl: String(payload.whatsappPayUrl ?? ""),
    paymentEmailSent: payload.paymentEmailSent === true,
    ...(typeof payload.paymentEmailError === "string"
      ? { paymentEmailError: payload.paymentEmailError }
      : {}),
    ...(typeof payload.cardHold === "string" ? { cardHold: payload.cardHold } : {}),
    ...(typeof payload.bookingConfirmed === "boolean"
      ? { bookingConfirmed: payload.bookingConfirmed }
      : {}),
    ...(typeof payload.cardHoldError === "string" ? { cardHoldError: payload.cardHoldError } : {}),
  };
}

export async function resendShortNoticePaymentEmail(
  ownerKey: string,
  reference: string,
): Promise<{
  record: ShortNoticeBookingSummary;
  payUrl: string;
  paymentEmailSent: true;
}> {
  const response = await fetch(`${WORKER_BASE}/owner/short-notice/resend-payment-email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({ reference, siteOrigin: currentSiteOrigin() }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not resend payment email"));
  }
  return {
    record: payload.record as ShortNoticeBookingSummary,
    payUrl: String(payload.payUrl ?? ""),
    paymentEmailSent: true,
  };
}

export async function offerAlternativeShortNoticeTime(
  ownerKey: string,
  reference: string,
  input: { offeredDate: string; offeredTime: string; ownerNote?: string },
): Promise<{
  record: ShortNoticeBookingSummary;
  acceptUrl: string;
  alternativeEmailSent: boolean;
  alternativeEmailError?: string;
}> {
  const response = await fetch(`${WORKER_BASE}/owner/short-notice/offer-alternative`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({
      reference,
      offeredDate: input.offeredDate,
      offeredTime: input.offeredTime,
      ownerNote: input.ownerNote ?? "",
      siteOrigin: currentSiteOrigin(),
    }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not offer alternative time"));
  }
  return {
    record: payload.record as ShortNoticeBookingSummary,
    acceptUrl: String(payload.acceptUrl ?? ""),
    alternativeEmailSent: payload.alternativeEmailSent === true,
    ...(typeof payload.alternativeEmailError === "string"
      ? { alternativeEmailError: payload.alternativeEmailError }
      : {}),
  };
}

export async function resendAlternativeShortNoticeEmail(
  ownerKey: string,
  reference: string,
): Promise<{
  record: ShortNoticeBookingSummary;
  acceptUrl: string;
  alternativeEmailSent: true;
}> {
  const response = await fetch(`${WORKER_BASE}/owner/short-notice/resend-alternative-email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({ reference, siteOrigin: currentSiteOrigin() }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not resend alternative-time email"));
  }
  return {
    record: payload.record as ShortNoticeBookingSummary,
    acceptUrl: String(payload.acceptUrl ?? ""),
    alternativeEmailSent: true,
  };
}

export async function withdrawAlternativeShortNoticeOffer(
  ownerKey: string,
  reference: string,
): Promise<ShortNoticeBookingSummary> {
  const response = await fetch(`${WORKER_BASE}/owner/short-notice/withdraw-alternative`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({ reference }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not withdraw alternative offer"));
  }
  return payload.record as ShortNoticeBookingSummary;
}

export type PublicAlternativeOfferSummary = {
  reference: string;
  status: string;
  amount: number;
  amountLabel: string;
  service: string;
  vehicle: string;
  customerName: string;
  pickupLabel: string;
  dropoffLabel: string;
  requestedDate: string;
  requestedTime: string;
  offeredDate: string | null;
  offeredTime: string | null;
  offeredNote: string | null;
  customerResponseNote: string | null;
  passengers: number;
  suitcases: number;
  flightNumber?: string;
  acceptPending: boolean;
  alreadyAccepted: boolean;
  alreadyDeclined: boolean;
  alreadyPaid: boolean;
};

export async function fetchPublicAlternativeOffer(
  token: string,
): Promise<PublicAlternativeOfferSummary> {
  const response = await fetch(
    `${WORKER_BASE}/short-notice/alternative-offer?token=${encodeURIComponent(token.trim())}`,
    {
      headers: { Accept: "application/json" },
      cache: "no-store",
    },
  );
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Response link not found"));
  }
  return payload.offer as PublicAlternativeOfferSummary;
}

export async function acceptAlternativeShortNoticeTime(
  token: string,
  customerNote?: string,
): Promise<{
  record: ShortNoticeBookingSummary;
  payUrl: string;
  paymentEmailSent: boolean;
  alreadyAccepted?: boolean;
}> {
  const response = await fetch(`${WORKER_BASE}/short-notice/accept-alternative`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      token,
      siteOrigin: currentSiteOrigin(),
      customerNote: customerNote ?? "",
    }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not accept alternative time"));
  }
  return {
    record: payload.record as ShortNoticeBookingSummary,
    payUrl: String(payload.payUrl ?? ""),
    paymentEmailSent: payload.paymentEmailSent === true,
    ...(payload.alreadyAccepted === true ? { alreadyAccepted: true } : {}),
  };
}

export async function declineAlternativeShortNoticeTime(
  token: string,
  customerNote?: string,
): Promise<{
  record: ShortNoticeBookingSummary;
  alreadyDeclined?: boolean;
}> {
  const response = await fetch(`${WORKER_BASE}/short-notice/decline-alternative`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      token,
      siteOrigin: currentSiteOrigin(),
      customerNote: customerNote ?? "",
    }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not decline alternative time"));
  }
  return {
    record: payload.record as ShortNoticeBookingSummary,
    ...(payload.alreadyDeclined === true ? { alreadyDeclined: true } : {}),
  };
}

export async function declineShortNoticeBooking(
  ownerKey: string,
  reference: string,
): Promise<ShortNoticeBookingSummary> {
  const response = await fetch(`${WORKER_BASE}/owner/short-notice/decline`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({ reference }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not decline short-notice booking"));
  }
  return payload.record as ShortNoticeBookingSummary;
}

export async function fetchPublicBookingNotice(): Promise<{
  minimumBookingNoticeHours: number;
  minibusMinimumBookingNoticeHours: number;
  minimumShortNoticeLeadHours: number;
  shortNoticeConfirmationWindowHours: number;
  /** 20% deposit switch from the owner dashboard. False when it can't be read: the customer pays in full. */
  cardBalanceDepositEnabled: boolean;
  /** When short-notice approvals start each morning ("07:00" when unknown). */
  ownerMorningStartTime?: string;
}> {
  try {
    const response = await fetch(`${WORKER_BASE}/booking-notice`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    const payload = await parseJson(response);
    if (!response.ok) {
      return {
        minimumBookingNoticeHours: MINIMUM_BOOKING_NOTICE_HOURS,
        minibusMinimumBookingNoticeHours: DEFAULT_MINIBUS_MINIMUM_BOOKING_NOTICE_HOURS,
        minimumShortNoticeLeadHours: MINIMUM_SHORT_NOTICE_LEAD_HOURS,
        shortNoticeConfirmationWindowHours: SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS,
        cardBalanceDepositEnabled: false,
      };
    }
    // Owner's morning start time (dashboard): every short-notice / overnight rule on this page uses it.
    setOwnerMorningStart(payload.ownerMorningStartTime);
    return {
      ownerMorningStartTime: normalizeOwnerMorningStartTime(payload.ownerMorningStartTime),
      cardBalanceDepositEnabled:
        (payload.cardBalanceDeposit as { enabled?: unknown } | undefined)?.enabled !== false,
      minimumBookingNoticeHours: normalizeMinimumBookingNoticeHours(
        payload.minimumBookingNoticeHours,
      ),
      minibusMinimumBookingNoticeHours: normalizeMinibusMinimumBookingNoticeHours(
        payload.minibusMinimumBookingNoticeHours,
      ),
      minimumShortNoticeLeadHours: normalizeMinimumShortNoticeLeadHours(
        payload.minimumShortNoticeLeadHours,
      ),
      shortNoticeConfirmationWindowHours: normalizeShortNoticeConfirmationWindowHours(
        payload.shortNoticeConfirmationWindowHours,
      ),
    };
  } catch {
    return {
      minimumBookingNoticeHours: MINIMUM_BOOKING_NOTICE_HOURS,
      minibusMinimumBookingNoticeHours: DEFAULT_MINIBUS_MINIMUM_BOOKING_NOTICE_HOURS,
      minimumShortNoticeLeadHours: MINIMUM_SHORT_NOTICE_LEAD_HOURS,
      shortNoticeConfirmationWindowHours: SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS,
      cardBalanceDepositEnabled: false,
    };
  }
}

export async function fetchPublicMinimumBookingNoticeHours(): Promise<number> {
  const notice = await fetchPublicBookingNotice();
  return notice.minimumBookingNoticeHours;
}

export async function updateCustomerPaymentWindowMinutes(
  ownerKey: string,
  minutes: number,
): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({
      action: "set-customer-payment-window",
      customerPaymentWindowMinutes: minutes,
    }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not save customer payment window"));
  }
  return payload.settings as BookingSettings;
}

export async function updateShortNoticeConfirmationWindowHours(
  ownerKey: string,
  hours: number,
): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({
      action: "set-confirmation-window",
      shortNoticeConfirmationWindowHours: hours,
    }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not save short-notice confirmation window"));
  }
  return payload.settings as BookingSettings;
}

/** Owner Dashboard → Availability: when short-notice approvals start each morning. */
export async function updateOwnerMorningStartTime(ownerKey: string, time: string): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({ action: "set-morning-start-time", ownerMorningStartTime: time }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not save the morning start time"));
  }
  return payload.settings as BookingSettings;
}

export async function updateMinimumShortNoticeLeadHours(
  ownerKey: string,
  hours: number,
): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({
      action: "set-lead-hours",
      minimumShortNoticeLeadHours: hours,
    }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not save minimum short-notice lead time"));
  }
  return payload.settings as BookingSettings;
}

export async function updateMinibusMinimumBookingNoticeHours(
  ownerKey: string,
  hours: number,
): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({
      action: "set-minibus-notice-hours",
      minibusMinimumBookingNoticeHours: hours,
    }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not save 7-Seater minimum booking notice"));
  }
  return payload.settings as BookingSettings;
}

export async function updateMinimumBookingNoticeHours(
  ownerKey: string,
  hours: number,
): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({
      action: "set-notice-hours",
      minimumBookingNoticeHours: hours,
    }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not save short-notice period"));
  }
  return payload.settings as BookingSettings;
}

export async function updateDepositCashSettings(
  ownerKey: string,
  settings: { enabled: boolean; percent: number; minimumGbp: number },
): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({
      action: "set-deposit-cash",
      depositCash: {
        enabled: settings.enabled === true,
        percent: settings.percent,
        minimumGbp: settings.minimumGbp,
      },
    }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not save Deposit + Cash settings"));
  }
  return payload.settings as BookingSettings;
}

export async function updatePostJourneyRequestSettings(
  ownerKey: string,
  settings: {
    tipRequestsEnabled: boolean;
    googleReviewRequestsEnabled: boolean;
    delayHours: number;
    googleReviewUrl: string;
  },
): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({ action: "set-post-journey-requests", postJourneyRequests: settings }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not save post-journey settings"));
  }
  return payload.settings as BookingSettings;
}

export async function updateCardBalanceDepositSettings(
  ownerKey: string,
  enabled: boolean,
): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({ action: "set-card-balance-deposit", cardBalanceDeposit: { enabled } }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not save the 20% deposit setting"));
  }
  return payload.settings as BookingSettings;
}

export async function fetchBookingSettings(ownerKey: string): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    headers: {
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    cache: "no-store",
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not load booking settings"));
  }
  return payload.settings as BookingSettings;
}

export type UnavailablePeriodWriteInput = {
  id?: string;
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
  note?: string;
  mode?: "request_only" | "no_availability";
  resource?: "minibus" | "executive";
};

export async function addUnavailablePeriod(
  ownerKey: string,
  input: UnavailablePeriodWriteInput,
): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({
      action: "add",
      startDate: input.startDate,
      startTime: input.startTime,
      endDate: input.endDate,
      endTime: input.endTime,
      note: input.note ?? "",
      mode: input.mode ?? "request_only",
      ...(input.resource === "minibus" || input.resource === "executive"
        ? { resource: input.resource }
        : {}),
    }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not add unavailable period"));
  }
  return payload.settings as BookingSettings;
}

export async function updateUnavailablePeriod(
  ownerKey: string,
  input: UnavailablePeriodWriteInput & { id: string },
): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({
      action: "update",
      id: input.id,
      startDate: input.startDate,
      startTime: input.startTime,
      endDate: input.endDate,
      endTime: input.endTime,
      note: input.note ?? "",
      mode: input.mode ?? "request_only",
      ...(input.resource === "minibus" || input.resource === "executive"
        ? { resource: input.resource }
        : {}),
    }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not update unavailable period"));
  }
  return payload.settings as BookingSettings;
}

export async function deleteUnavailablePeriod(
  ownerKey: string,
  id: string,
): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-Owner-Key": ownerKey.trim(),
    },
    body: JSON.stringify({ action: "delete", id }),
  });
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Could not delete unavailable period"));
  }
  return payload.settings as BookingSettings;
}

/** @deprecated Use addUnavailablePeriod / update / delete */
export async function saveBookingSettings(
  ownerKey: string,
  _legacy: string | null,
): Promise<BookingSettings> {
  void _legacy;
  return fetchBookingSettings(ownerKey);
}

export async function fetchPublicShortNotice(
  token: string,
): Promise<PublicShortNoticeSummary> {
  const response = await fetch(
    `${WORKER_BASE}/short-notice?token=${encodeURIComponent(token.trim())}`,
    {
      headers: { Accept: "application/json" },
      cache: "no-store",
    },
  );
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(String(payload.error || "Payment link not found"));
  }
  return payload.booking as PublicShortNoticeSummary;
}

export async function updateSaveQuoteSettings(ownerKey: string, saveQuote: SaveQuoteSettings): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() },
    body: JSON.stringify({ action: "set-save-quote", saveQuote }),
  });
  const payload = await parseJson(response);
  if (!response.ok) throw new Error(String(payload.error || "Could not save settings"));
  return payload.settings as BookingSettings;
}

export async function setReturnOfferEmails(ownerKey: string, enabled: boolean): Promise<BookingSettings> {
  const response = await fetch(`${WORKER_BASE}/owner/booking-settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() },
    body: JSON.stringify({ action: "set-return-offer-emails", enabled }),
  });
  const payload = await parseJson(response);
  const saved = payload.settings as BookingSettings | undefined;
  if (!response.ok || !saved || Boolean(saved.returnOffersEnabledSince) !== enabled) {
    throw new Error("Could not confirm the 5% offer setting. Refresh to check.");
  }
  return saved;
}
