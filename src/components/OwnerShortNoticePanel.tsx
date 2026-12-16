"use client";

import {
  normalizeOwnerMorningStartTime,
  ownerMorningStartChoices,
  parseOwnerMorningStart,
  formatOwnerMorningStart,
} from "../../shared/owner-morning-start";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  MINIMUM_BOOKING_NOTICE_HOURS,
  MINIMUM_SHORT_NOTICE_LEAD_HOURS,
  MAX_MINIMUM_BOOKING_NOTICE_HOURS,
  MAX_MINIMUM_SHORT_NOTICE_LEAD_HOURS,
  MAX_SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS,
  MIN_MINIMUM_BOOKING_NOTICE_HOURS,
  MIN_MINIMUM_SHORT_NOTICE_LEAD_HOURS,
  MIN_SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS,
  CUSTOMER_PAYMENT_WINDOW_MINUTES_DEFAULT,
  CUSTOMER_PAYMENT_WINDOW_OPTIONS_MINUTES,
  SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS,
  formatHoursUntilPickupLabel,
  formatUnavailablePeriodRangeLabel,
  isUnavailablePeriodExpired,
  normalizeMinimumBookingNoticeHours,
  normalizeMinimumShortNoticeLeadHours,
  customerPaymentWindowOptionLabel,
  normalizeCustomerPaymentWindowMinutes,
  normalizeShortNoticeConfirmationWindowHours,
  ownerUnavailablePeriodModeLabel,
  parseMinimumBookingNoticeHoursInput,
  parseMinimumShortNoticeLeadHoursInput,
  parseCustomerPaymentWindowMinutes,
  parseShortNoticeConfirmationWindowHoursInput,
  vehicleServiceLabel,
} from "../../shared/booking-notice";
import { formatShortNoticeDeadlineLine, formatShortNoticeRemainingLabel } from "../../shared/short-notice-booking";
import {
  formatCustomerPaymentDeadline,
  formatLondonClockTime,
  formatPaymentTimeRemaining,
} from "../../shared/uk-time";
import { hoursUntilPickup } from "../../shared/refund-ops";
import { SITE } from "@/lib/data";
import OwnerFareRecommendation from "@/components/OwnerFareRecommendation";
import { vehicleCustomerLabel } from "../../shared/vehicle-display";
import {
  addUnavailablePeriod,
  approveShortNoticeBooking,
  declineShortNoticeBooking,
  deleteUnavailablePeriod,
  fetchArchivedShortNoticeBookings,
  fetchBookingSettings,
  fetchShortNoticeBookings,
  offerAlternativeShortNoticeTime,
  removeShortNoticeFromDashboard,
  resendAlternativeShortNoticeEmail,
  resendShortNoticePaymentEmail,
  restoreShortNoticeToDashboard,
  updateMinimumBookingNoticeHours,
  updateOwnerMorningStartTime,
  updateMinimumShortNoticeLeadHours,
  updateCustomerPaymentWindowMinutes,
  updateShortNoticeConfirmationWindowHours,
  updateUnavailablePeriod,
  withdrawAlternativeShortNoticeOffer,
  type BookingSettings,
  type ShortNoticeBookingSummary,
  type UnavailablePeriodSummary,
} from "@/lib/short-notice-api";
import OwnerSaveQuoteSettings from "@/components/OwnerSaveQuoteSettings";
import OwnerDepositCashSettings from "@/components/OwnerDepositCashSettings";
import OwnerCardBalanceDepositSettings from "@/components/OwnerCardBalanceDepositSettings";
import OwnerPostJourneyRequestSettings from "@/components/OwnerPostJourneyRequestSettings";
import {
  LUGGAGE_CAPACITY_OWNER_REASON,
  formatOwnerLargeBagsLabel,
  hasLuggageCapacityHold,
  ownerHoldReasonLabel,
} from "../../shared/vehicle-capacity";

type OwnerShortNoticePanelProps = {
  ownerKey: string;
  /** manage = notice hours and saved periods. requests = the approval queue. */
  section?: "manage" | "requests";
  onManageAvailability?: () => void;
  onSettingsChange?: (settings: BookingSettings) => void;
};

type PeriodDraft = {
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
  note: string;
  mode: "request_only" | "no_availability";
};

const EMPTY_DRAFT: PeriodDraft = {
  startDate: "",
  startTime: "00:30",
  endDate: "",
  endTime: "08:00",
  note: "",
  mode: "request_only",
};

function statusLabel(
  status: string,
  booking?: { expiryReason?: string },
): string {
  switch (status) {
    case "SHORT_NOTICE_AWAITING_APPROVAL":
      return "Short-notice request · Awaiting your decision";
    case "SHORT_NOTICE_ALTERNATIVE_OFFERED":
      return "Alternative time offered · Awaiting customer response";
    case "SHORT_NOTICE_APPROVED":
      return "AWAITING PAYMENT";
    case "SHORT_NOTICE_DECLINED":
      return "Declined";
    case "SHORT_NOTICE_ALTERNATIVE_DECLINED":
      return "Alternative declined by customer";
    case "SHORT_NOTICE_PAID":
      return "Customer paid · Confirmed";
    case "SHORT_NOTICE_EXPIRED":
      return booking?.expiryReason === "response_window"
        ? "Expired — not confirmed"
        : "PAYMENT EXPIRED";
    default:
      return status;
  }
}

function shortNoticeResponseCountdown(
  booking: ShortNoticeBookingSummary,
  nowMs: number,
): { remainingLabel: string; respondBy: string; expired: boolean; urgent: boolean } | null {
  if (!booking.underMinimumNotice || !booking.shortNoticeExpiresAt) return null;
  if (
    booking.status !== "SHORT_NOTICE_AWAITING_APPROVAL" &&
    booking.expiryReason !== "response_window"
  ) {
    return null;
  }
  const deadline = new Date(booking.shortNoticeExpiresAt).getTime();
  if (Number.isNaN(deadline)) return null;
  const respondBy = formatLondonClockTime(booking.shortNoticeExpiresAt);
  if (booking.expiryReason === "response_window" || booking.status === "SHORT_NOTICE_EXPIRED" || nowMs >= deadline) {
    return { remainingLabel: "Expired — not confirmed", respondBy, expired: true, urgent: true };
  }
  const remainingLabel = formatShortNoticeRemainingLabel(
    booking.shortNoticeExpiresAt,
    new Date(nowMs),
  );
  if (!remainingLabel) return null;
  const minutes = Math.max(1, Math.ceil((deadline - nowMs) / 60000));
  return {
    remainingLabel,
    respondBy,
    expired: false,
    urgent: minutes <= 15,
  };
}

function paymentWindowExpired(booking: ShortNoticeBookingSummary, nowMs: number): boolean {
  if (booking.expiryReason === "response_window") return false;
  if (booking.status === "SHORT_NOTICE_EXPIRED") return true;
  if (booking.status !== "SHORT_NOTICE_APPROVED" || !booking.paymentExpiresAt) return false;
  const deadline = new Date(booking.paymentExpiresAt).getTime();
  return !Number.isNaN(deadline) && nowMs >= deadline;
}

function OwnerPaymentDueLine({
  booking,
  nowMs,
}: {
  booking: ShortNoticeBookingSummary;
  nowMs: number;
}) {
  if (booking.status !== "SHORT_NOTICE_APPROVED" && booking.status !== "SHORT_NOTICE_EXPIRED") {
    return null;
  }
  if (booking.expiryReason === "response_window" || paymentWindowExpired(booking, nowMs)) return null;
  if (booking.status !== "SHORT_NOTICE_APPROVED" || !booking.paymentExpiresAt) return null;
  const deadline = formatCustomerPaymentDeadline(booking.paymentExpiresAt);
  if (!deadline) return null;
  return (
    <div className="text-xs text-white/80" data-owner-payment-due>
      <p>Payment due by: {deadline.time}</p>
      <p>Time remaining: {formatPaymentTimeRemaining(booking.paymentExpiresAt, new Date(nowMs))}</p>
    </div>
  );
}

function ShortNoticeDeadlineLine({
  booking,
  nowMs,
}: {
  booking: ShortNoticeBookingSummary;
  nowMs: number;
}) {
  const countdown = shortNoticeResponseCountdown(booking, nowMs);
  if (!countdown) return null;
  return (
    <p
      className={`text-xs font-semibold ${countdown.urgent ? "text-amber-200" : "text-white/80"}`}
      data-short-notice-deadline
    >
      {countdown.expired
        ? "Expired — not confirmed"
        : formatShortNoticeDeadlineLine(booking.shortNoticeExpiresAt ?? "", new Date(nowMs))}
    </p>
  );
}

function ownerFacingStatusLabel(booking: ShortNoticeBookingSummary, now = new Date()): string {
  if (booking.status === "SHORT_NOTICE_APPROVED") {
    return paymentStatusLabel(booking, now);
  }
  return statusLabel(booking.status, booking);
}

function paymentStatusLabel(booking: ShortNoticeBookingSummary, now = new Date()): string {
  if (booking.status === "SHORT_NOTICE_PAID") return "Customer paid";
  if (
    booking.status === "SHORT_NOTICE_DECLINED" ||
    booking.status === "SHORT_NOTICE_ALTERNATIVE_DECLINED" ||
    booking.status === "SHORT_NOTICE_AWAITING_APPROVAL" ||
    booking.status === "SHORT_NOTICE_ALTERNATIVE_OFFERED"
  ) {
    return "No payment taken";
  }
  const remainingHours = hoursUntilPickup(booking.booking.tripDate, booking.booking.tripTime, now);
  if (remainingHours != null && remainingHours < 0) return "Pickup time has passed";
  if (booking.status === "SHORT_NOTICE_EXPIRED") {
    return booking.expiryReason === "response_window" ? "Expired — not confirmed" : "PAYMENT EXPIRED";
  }
  if (booking.status === "SHORT_NOTICE_APPROVED") {
    if (
      booking.paymentExpiresAt &&
      !Number.isNaN(new Date(booking.paymentExpiresAt).getTime()) &&
      new Date(booking.paymentExpiresAt).getTime() <= now.getTime()
    ) {
      return "PAYMENT EXPIRED";
    }
    return "AWAITING PAYMENT";
  }
  return "—";
}

function formatCompactTripWhen(date: string, time: string): string {
  const raw = `${date}T${time || "00:00"}:00`;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return [date, time].filter(Boolean).join(" · ");
  }
  const day = new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "Europe/London",
  }).format(parsed);
  return `${day} · ${time || "—"}`;
}

function truncateLabel(value: string, max = 34): string {
  const text = value.trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

function splitLocal(value: string): { date: string; time: string } {
  const match = value.trim().match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
  if (!match) return { date: "", time: "" };
  return { date: match[1]!, time: match[2]! };
}

function draftFromPeriod(period: UnavailablePeriodSummary): PeriodDraft {
  const start = splitLocal(period.startLocal);
  const end = splitLocal(period.endLocal);
  return {
    startDate: start.date,
    startTime: start.time || "00:00",
    endDate: end.date,
    endTime: end.time || "00:00",
    note: period.note ?? "",
    mode: period.mode === "no_availability" ? "no_availability" : "request_only",
  };
}

function securePayUrlForBooking(booking: ShortNoticeBookingSummary): string {
  const token = booking.paymentToken?.trim();
  if (!token) return "";
  const origin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin.replace(/\/$/, "")
      : SITE.url.replace(/\/$/, "");
  return `${origin}/pay/short-notice/?token=${encodeURIComponent(token)}`;
}

function whatsappShareUrl(booking: ShortNoticeBookingSummary, payUrl: string): string {
  const deadline = booking.paymentExpiresAt
    ? formatCustomerPaymentDeadline(booking.paymentExpiresAt)
    : null;
  const due = deadline
    ? ` Please complete payment by ${deadline.time} on ${deadline.date}.`
    : "";
  const text = encodeURIComponent(
    `Hi ${booking.booking.customerName}, your journey is reserved pending payment.${due} Pay securely here: ${payUrl}`,
  );
  const mobile = booking.booking.mobileNumber.replace(/\D/g, "").replace(/^0/, "44");
  return mobile ? `https://wa.me/${mobile}?text=${text}` : `https://wa.me/?text=${text}`;
}

/** "07:30" for a "07:00" start: the 30-minute approval window after the morning start. */
function earliestPickupAfterMorningStart(time: string): string {
  const minutes = parseOwnerMorningStart(time);
  return minutes == null ? "—" : formatOwnerMorningStart(minutes + 30);
}

export default function OwnerShortNoticePanel({
  ownerKey,
  section = "requests",
  onManageAvailability,
  onSettingsChange,
}: OwnerShortNoticePanelProps) {
  const [bookings, setBookings] = useState<ShortNoticeBookingSummary[]>([]);
  const [archived, setArchived] = useState<ShortNoticeBookingSummary[]>([]);
  const [periods, setPeriods] = useState<UnavailablePeriodSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyRef, setBusyRef] = useState("");
  const [savingSettings, setSavingSettings] = useState(false);
  const [noticeHoursDraft, setNoticeHoursDraft] = useState(String(MINIMUM_BOOKING_NOTICE_HOURS));
  const [savedNoticeHours, setSavedNoticeHours] = useState(MINIMUM_BOOKING_NOTICE_HOURS);
  const [leadHoursDraft, setLeadHoursDraft] = useState(String(MINIMUM_SHORT_NOTICE_LEAD_HOURS));
  const [morningStartDraft, setMorningStartDraft] = useState(normalizeOwnerMorningStartTime(undefined));
  const [savedMorningStart, setSavedMorningStart] = useState(normalizeOwnerMorningStartTime(undefined));
  const [savedLeadHours, setSavedLeadHours] = useState(MINIMUM_SHORT_NOTICE_LEAD_HOURS);
  const [confirmationWindowDraft, setConfirmationWindowDraft] = useState(
    String(SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS),
  );
  const [savedConfirmationWindowHours, setSavedConfirmationWindowHours] = useState(
    SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS,
  );
  const [paymentWindowDraft, setPaymentWindowDraft] = useState(
    String(CUSTOMER_PAYMENT_WINDOW_MINUTES_DEFAULT),
  );
  const [savedPaymentWindowMinutes, setSavedPaymentWindowMinutes] = useState(
    CUSTOMER_PAYMENT_WINDOW_MINUTES_DEFAULT,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [bookingSettings, setBookingSettings] = useState<BookingSettings | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<PeriodDraft>(EMPTY_DRAFT);
  const [payLinks, setPayLinks] = useState<
    Record<string, { payUrl: string; whatsappPayUrl: string }>
  >({});
  const [offerDrafts, setOfferDrafts] = useState<
    Record<string, { offeredDate: string; offeredTime: string; ownerNote: string; open: boolean }>
  >({});
  /** Collapsed by default — only expanded refs show full details/controls. */
  const [expandedRefs, setExpandedRefs] = useState<Record<string, boolean>>({});
  const [confirmRemoveRef, setConfirmRemoveRef] = useState<string | null>(null);
  const [confirmApproveRef, setConfirmApproveRef] = useState<string | null>(null);
  const [confirmDeclineRef, setConfirmDeclineRef] = useState<string | null>(null);
  const [confirmOfferRef, setConfirmOfferRef] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [expandedArchivedRefs, setExpandedArchivedRefs] = useState<Record<string, boolean>>({});

  function isExpanded(reference: string): boolean {
    return expandedRefs[reference] === true;
  }

  function toggleExpanded(reference: string) {
    setExpandedRefs((current) => ({
      ...current,
      [reference]: !current[reference],
    }));
  }

  function isArchivedExpanded(reference: string): boolean {
    return expandedArchivedRefs[reference] === true;
  }

  function toggleArchivedExpanded(reference: string) {
    setExpandedArchivedRefs((current) => ({
      ...current,
      [reference]: !current[reference],
    }));
  }

  function offerDraftFor(reference: string) {
    return (
      offerDrafts[reference] ?? {
        offeredDate: "",
        offeredTime: "",
        ownerNote: "",
        open: false,
      }
    );
  }

  function patchOfferDraft(
    reference: string,
    patch: Partial<{ offeredDate: string; offeredTime: string; ownerNote: string; open: boolean }>,
  ) {
    setOfferDrafts((current) => ({
      ...current,
      [reference]: { ...offerDraftFor(reference), ...patch },
    }));
  }

  const applySettings = useCallback((settings: BookingSettings | { unavailablePeriods?: UnavailablePeriodSummary[]; minimumBookingNoticeHours?: number; minimumShortNoticeLeadHours?: number; shortNoticeConfirmationWindowHours?: number; customerPaymentWindowMinutes?: number; depositCash?: BookingSettings["depositCash"] }) => {
    onSettingsChange?.(settings as BookingSettings);
    setPeriods(Array.isArray(settings.unavailablePeriods) ? settings.unavailablePeriods : []);
    const hours = normalizeMinimumBookingNoticeHours(settings.minimumBookingNoticeHours);
    const lead = normalizeMinimumShortNoticeLeadHours(settings.minimumShortNoticeLeadHours);
    const confirmationWindow = normalizeShortNoticeConfirmationWindowHours(
      settings.shortNoticeConfirmationWindowHours,
    );
    setSavedNoticeHours(hours);
    setNoticeHoursDraft(String(hours));
    setSavedLeadHours(lead);
    setLeadHoursDraft(String(lead));
    const morning = normalizeOwnerMorningStartTime(
      (settings as { ownerMorningStartTime?: string }).ownerMorningStartTime,
    );
    setSavedMorningStart(morning);
    setMorningStartDraft(morning);
    setSavedConfirmationWindowHours(confirmationWindow);
    setConfirmationWindowDraft(String(confirmationWindow));
    const paymentWindow = normalizeCustomerPaymentWindowMinutes(
      settings.customerPaymentWindowMinutes,
    );
    setSavedPaymentWindowMinutes(paymentWindow);
    setPaymentWindowDraft(String(paymentWindow));
    if ("updatedAt" in settings || "depositCash" in settings) {
      setBookingSettings(settings as BookingSettings);
    }
  }, [onSettingsChange]);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      // Load active + settings first so an older Worker without /archived
      // does not blank the whole Short-notice panel.
      const [list, settings] = await Promise.all([
        fetchShortNoticeBookings(ownerKey),
        fetchBookingSettings(ownerKey),
      ]);
      setBookings(list);
      applySettings(settings);
      try {
        const archivedList = await fetchArchivedShortNoticeBookings(ownerKey);
        setArchived(archivedList);
      } catch {
        setArchived([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load short-notice requests");
    } finally {
      setLoading(false);
    }
  }, [ownerKey, applySettings]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30000);
    return () => window.clearInterval(id);
  }, []);

  const sortedPeriods = useMemo(
    () =>
      [...periods]
        .filter(
          (period) =>
            period.resource !== "minibus" &&
            period.resource !== "executive" &&
            !isUnavailablePeriodExpired(period),
        )
        .sort((a, b) => a.startLocal.localeCompare(b.startLocal)),
    [periods],
  );

  async function handleSaveNoticeHours() {
    setSavingSettings(true);
    setError("");
    setMessage("");
    try {
      const parsed = parseMinimumBookingNoticeHoursInput(noticeHoursDraft);
      if (parsed == null) {
        throw new Error("Enter a whole number of hours between 1 and 48.");
      }
      const settings = await updateMinimumBookingNoticeHours(ownerKey, parsed);
      applySettings(settings);
      setMessage(`Short-notice period saved: ${parsed} hours.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save short-notice period");
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleSaveLeadHours() {
    setSavingSettings(true);
    setError("");
    setMessage("");
    try {
      const parsed = parseMinimumShortNoticeLeadHoursInput(leadHoursDraft);
      if (parsed == null) {
        throw new Error("Enter a whole number of hours between 1 and 47.");
      }
      if (parsed >= savedNoticeHours) {
        throw new Error(
          `Minimum short-notice lead time must be lower than the short-notice period (${savedNoticeHours} hours).`,
        );
      }
      const settings = await updateMinimumShortNoticeLeadHours(ownerKey, parsed);
      applySettings(settings);
      setMessage(`Minimum short-notice lead time saved: ${parsed} hours.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save minimum short-notice lead time");
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleSaveMorningStart() {
    setSavingSettings(true);
    setError("");
    setMessage("");
    try {
      if (parseOwnerMorningStart(morningStartDraft) == null) {
        throw new Error("Choose a time between 04:00 and 11:00.");
      }
      const settings = await updateOwnerMorningStartTime(ownerKey, morningStartDraft);
      applySettings(settings);
      setMessage(`Morning start time saved: ${morningStartDraft}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the morning start time");
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleSaveConfirmationWindow() {
    setSavingSettings(true);
    setError("");
    setMessage("");
    try {
      const parsed = parseShortNoticeConfirmationWindowHoursInput(confirmationWindowDraft);
      if (parsed == null) {
        throw new Error("Enter a whole number of hours between 1 and 4.");
      }
      const settings = await updateShortNoticeConfirmationWindowHours(ownerKey, parsed);
      applySettings(settings);
      setMessage(
        `Short-notice confirmation window saved: ${parsed} ${parsed === 1 ? "hour" : "hours"}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save short-notice confirmation window");
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleSaveCustomerPaymentWindow() {
    setSavingSettings(true);
    setError("");
    setMessage("");
    try {
      const parsed = parseCustomerPaymentWindowMinutes(paymentWindowDraft);
      if (parsed == null) {
        throw new Error("Choose 15, 30, 45, or 60 minutes, or 90 minutes, 2, 3, or 4 hours.");
      }
      const settings = await updateCustomerPaymentWindowMinutes(ownerKey, parsed);
      applySettings(settings);
      setMessage(
        `Customer payment window saved: ${customerPaymentWindowOptionLabel(parsed)}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save customer payment window");
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleSavePeriod() {
    setSavingSettings(true);
    setError("");
    setMessage("");
    try {
      if (!draft.startDate || !draft.startTime || !draft.endDate || !draft.endTime) {
        throw new Error("Choose start and end date/time.");
      }
      const payload = {
        startDate: draft.startDate,
        startTime: draft.startTime,
        endDate: draft.endDate,
        endTime: draft.endTime,
        note: draft.note,
        mode: draft.mode,
      };
      const settings = editingId
        ? await updateUnavailablePeriod(ownerKey, { ...payload, id: editingId })
        : await addUnavailablePeriod(ownerKey, payload);
      applySettings(settings);
      setShowAdd(false);
      setEditingId(null);
      setDraft(EMPTY_DRAFT);
      setMessage(editingId ? "Unavailable period updated." : "Unavailable period added.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save period");
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleDeletePeriod(id: string) {
    setSavingSettings(true);
    setError("");
    setMessage("");
    try {
      const settings = await deleteUnavailablePeriod(ownerKey, id);
      applySettings(settings);
      if (editingId === id) {
        setEditingId(null);
        setShowAdd(false);
        setDraft(EMPTY_DRAFT);
      }
      setMessage("Unavailable period deleted.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete period");
    } finally {
      setSavingSettings(false);
    }
  }

  async function handleApprove(booking: ShortNoticeBookingSummary) {
    setBusyRef(booking.reference);
    setError("");
    setMessage("");
    try {
      const result = await approveShortNoticeBooking(ownerKey, booking.reference);
      setPayLinks((current) => ({
        ...current,
        [booking.reference]: {
          payUrl: result.payUrl,
          whatsappPayUrl: result.whatsappPayUrl,
        },
      }));
      if (result.cardHold === "captured" && result.bookingConfirmed) {
        setMessage(
          `Approved ${booking.reference}. The customer's card was charged and the booking is confirmed — they've been emailed.`,
        );
        await load();
        return;
      }
      const holdNote =
        result.cardHold === "capture_failed"
          ? ` The card hold couldn't be charged (${result.cardHoldError || "Stripe refused it"}) — share the payment link instead.`
          : result.cardHold === "captured"
            ? ` The card was charged but the confirmation didn't finish (${result.cardHoldError || "unknown error"}) — check the booking.`
            : "";
      const emailNote = result.paymentEmailSent
        ? " Payment email sent to the customer."
        : result.paymentEmailError
          ? ` Payment email not sent (${result.paymentEmailError}).`
          : " Payment email not sent.";
      setMessage(
        `Approved ${booking.reference}. Share the secure payment link with the customer.${emailNote}${holdNote}`,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not approve");
    } finally {
      setBusyRef("");
    }
  }

  async function handleResendPaymentEmail(booking: ShortNoticeBookingSummary) {
    setBusyRef(booking.reference);
    setError("");
    setMessage("");
    try {
      await resendShortNoticePaymentEmail(ownerKey, booking.reference);
      setMessage(`Payment email resent for ${booking.reference}.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not resend payment email");
    } finally {
      setBusyRef("");
    }
  }

  async function handleOfferAlternative(booking: ShortNoticeBookingSummary) {
    const draft = offerDraftFor(booking.reference);
    setBusyRef(booking.reference);
    setError("");
    setMessage("");
    try {
      if (!draft.offeredDate || !draft.offeredTime) {
        throw new Error("Enter an alternative date and time.");
      }
      const result = await offerAlternativeShortNoticeTime(ownerKey, booking.reference, {
        offeredDate: draft.offeredDate,
        offeredTime: draft.offeredTime,
        ownerNote: draft.ownerNote,
      });
      const emailNote = result.alternativeEmailSent
        ? " Alternative-time email sent to the customer."
        : result.alternativeEmailError
          ? ` Alternative-time email not sent (${result.alternativeEmailError}).`
          : " Alternative-time email not sent.";
      const linkNote = result.acceptUrl
        ? ` Accept link uses this site: ${result.acceptUrl.split("/accept-alternative-time")[0] || "current preview"}.`
        : "";
      setMessage(`Offered alternative time for ${booking.reference}.${emailNote}${linkNote}`);
      patchOfferDraft(booking.reference, { open: false });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not offer alternative time");
    } finally {
      setBusyRef("");
    }
  }

  async function handleResendAlternativeEmail(booking: ShortNoticeBookingSummary) {
    setBusyRef(booking.reference);
    setError("");
    setMessage("");
    try {
      await resendAlternativeShortNoticeEmail(ownerKey, booking.reference);
      setMessage(`Alternative-time email resent for ${booking.reference}.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not resend alternative-time email");
    } finally {
      setBusyRef("");
    }
  }

  async function handleWithdrawOffer(booking: ShortNoticeBookingSummary) {
    setBusyRef(booking.reference);
    setError("");
    setMessage("");
    try {
      await withdrawAlternativeShortNoticeOffer(ownerKey, booking.reference);
      setMessage(`Withdrawn alternative offer for ${booking.reference}.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not withdraw offer");
    } finally {
      setBusyRef("");
    }
  }

  async function handleDecline(booking: ShortNoticeBookingSummary) {
    setBusyRef(booking.reference);
    setError("");
    setMessage("");
    try {
      await declineShortNoticeBooking(ownerKey, booking.reference);
      setMessage(`Declined ${booking.reference}.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not decline");
    } finally {
      setBusyRef("");
    }
  }

  async function handleRemoveFromDashboard(booking: ShortNoticeBookingSummary) {
    setBusyRef(booking.reference);
    setError("");
    setMessage("");
    try {
      await removeShortNoticeFromDashboard(ownerKey, booking.reference);
      setConfirmRemoveRef(null);
      setMessage(
        `Removed ${booking.reference} from the active dashboard. Record kept under Archived / Removed.`,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove from dashboard");
    } finally {
      setBusyRef("");
    }
  }

  async function handleRestoreToDashboard(booking: ShortNoticeBookingSummary) {
    setBusyRef(booking.reference);
    setError("");
    setMessage("");
    try {
      await restoreShortNoticeToDashboard(ownerKey, booking.reference);
      setMessage(`Restored ${booking.reference} to the active dashboard.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not restore to dashboard");
    } finally {
      setBusyRef("");
    }
  }

  async function copyPayUrl(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setMessage("Payment link copied.");
    } catch {
      setError("Could not copy link — select and copy it manually.");
    }
  }

  const editorOpen = showAdd || Boolean(editingId);

  const fieldClass =
    "box-border mt-1 block min-h-11 w-full min-w-0 max-w-full rounded-xl border border-white/20 bg-navy px-3 py-2 text-base text-white outline-none focus:border-emerald [color-scheme:dark]";

  const manageControls = (
      <div className="w-full min-w-0 max-w-full rounded-xl border border-emerald/30 bg-emerald/10 p-3 sm:p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold uppercase tracking-wider text-emerald">
              Booking Availability
            </p>
            <h2 className="mt-1 text-lg font-bold text-white">Short-notice period</h2>
            <p className="mt-1 break-words text-sm text-white/65">
              Bookings inside this period require owner approval before payment. This applies to
              Saloon and Estate. Executive and the 7-Seater each have their own availability.
            </p>
          </div>
        </div>
        <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
          <label className="block min-w-0 text-sm text-white/70">
            Hours
            <input
              type="number"
              inputMode="numeric"
              min={MIN_MINIMUM_BOOKING_NOTICE_HOURS}
              max={MAX_MINIMUM_BOOKING_NOTICE_HOURS}
              step={1}
              value={noticeHoursDraft}
              onChange={(event) => setNoticeHoursDraft(event.target.value)}
              className={`${fieldClass} sm:w-32`}
              aria-describedby="short-notice-period-help"
            />
          </label>
          <button
            type="button"
            disabled={savingSettings}
            onClick={() => void handleSaveNoticeHours()}
            className="min-h-11 w-full rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60 sm:w-auto"
          >
            {savingSettings ? "Saving…" : "Save short-notice period"}
          </button>
        </div>
        <p id="short-notice-period-help" className="mt-2 break-words text-xs text-white/45">
          Current value: {savedNoticeHours} hours. Allowed range {MIN_MINIMUM_BOOKING_NOTICE_HOURS}–
          {MAX_MINIMUM_BOOKING_NOTICE_HOURS} hours. Exactly {savedNoticeHours}h00 uses normal
          payment; anything under that is a short-notice request.
        </p>
        {message.startsWith("Short-notice period saved") ? (
          <p className="mt-2 text-sm text-emerald" role="status">
            {message}
          </p>
        ) : null}

        <div className="mt-6 border-t border-white/10 pt-4">
          <h3 className="text-lg font-bold text-white">Minimum short-notice lead time</h3>
          <p className="mt-1 break-words text-sm text-white/65">
            Customers cannot request a pickup sooner than this. Anything from this lead time up to
            the short-notice period is a short-notice request.
          </p>
          <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
            <label className="block min-w-0 text-sm text-white/70">
              Hours
              <input
                type="number"
                inputMode="numeric"
                min={MIN_MINIMUM_SHORT_NOTICE_LEAD_HOURS}
                max={MAX_MINIMUM_SHORT_NOTICE_LEAD_HOURS}
                step={1}
                value={leadHoursDraft}
                onChange={(event) => setLeadHoursDraft(event.target.value)}
                className={`${fieldClass} sm:w-32`}
                aria-describedby="short-notice-lead-help"
              />
            </label>
            <button
              type="button"
              disabled={savingSettings}
              onClick={() => void handleSaveLeadHours()}
              className="min-h-11 w-full rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60 sm:w-auto"
            >
              {savingSettings ? "Saving…" : "Save lead time"}
            </button>
          </div>
          <p id="short-notice-lead-help" className="mt-2 break-words text-xs text-white/45">
            Current value: {savedLeadHours} hours. Must be a whole number lower than the{" "}
            {savedNoticeHours}-hour short-notice period. Under {savedLeadHours} hours cannot be
            requested.
          </p>
          {message.startsWith("Minimum short-notice lead time saved") ? (
            <p className="mt-2 text-sm text-emerald" role="status">
              {message}
            </p>
          ) : null}
        </div>

        <div className="mt-6 border-t border-white/10 pt-4">
          <h3 className="text-lg font-bold text-white">Morning start time</h3>
          <p className="mt-1 break-words text-sm text-white/65">
            When you start approving short-notice bookings each morning. A booking made overnight
            for that morning usually can&apos;t be picked up until 30 minutes after this. The same
            time is used on the website, WhatsApp and the phone line.
          </p>
          <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
            <label className="block min-w-0 text-sm text-white/70">
              Time
              <select
                value={morningStartDraft}
                onChange={(event) => setMorningStartDraft(event.target.value)}
                className={`${fieldClass} sm:w-32`}
                aria-describedby="owner-morning-start-help"
              >
                {ownerMorningStartChoices().map((time) => (
                  <option key={time} value={time}>
                    {time}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              disabled={savingSettings || morningStartDraft === savedMorningStart}
              onClick={() => void handleSaveMorningStart()}
              className="min-h-11 w-full rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60 sm:w-auto"
            >
              {savingSettings ? "Saving…" : "Save morning start"}
            </button>
          </div>
          <p id="owner-morning-start-help" className="mt-2 break-words text-xs text-white/45">
            Current value: {savedMorningStart}. Earliest pickup for a booking made in the night:{" "}
            {earliestPickupAfterMorningStart(morningStartDraft)}
            {morningStartDraft !== savedMorningStart ? " (after you save)" : ""}.
          </p>
          {message.startsWith("Morning start time saved") ? (
            <p className="mt-2 text-sm text-emerald" role="status">
              {message}
            </p>
          ) : null}
        </div>

        <div className="mt-6 border-t border-white/10 pt-4">
          <h3 className="text-lg font-bold text-white">Short-notice confirmation window</h3>
          <p id="short-notice-confirmation-window-help" className="mt-1 break-words text-sm text-white/65">
            How long you have to confirm availability before an unanswered short-notice request automatically expires.
          </p>
          <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
            <label className="block min-w-0 text-sm text-white/70">
              Hours
              <input
                type="number"
                inputMode="numeric"
                min={MIN_SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS}
                max={MAX_SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS}
                step={1}
                value={confirmationWindowDraft}
                onChange={(event) => setConfirmationWindowDraft(event.target.value)}
                className={`${fieldClass} sm:w-32`}
                aria-describedby="short-notice-confirmation-window-help"
              />
            </label>
            <button
              type="button"
              disabled={savingSettings}
              onClick={() => void handleSaveConfirmationWindow()}
              className="min-h-11 w-full rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60 sm:w-auto"
            >
              {savingSettings ? "Saving…" : "Save confirmation window"}
            </button>
          </div>
          <p className="mt-2 break-words text-xs text-white/45">
            Current value: {savedConfirmationWindowHours}{" "}
            {savedConfirmationWindowHours === 1 ? "hour" : "hours"}. Allowed range{" "}
            {MIN_SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS}–{MAX_SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS}{" "}
            hours. Changing this does not move deadlines already stored on pending requests.
          </p>
          {message.startsWith("Short-notice confirmation window saved") ? (
            <p className="mt-2 text-sm text-emerald" role="status">
              {message}
            </p>
          ) : null}
        </div>

        <div className="mt-6 border-t border-white/10 pt-4">
          <h3 className="text-lg font-bold text-white">Customer payment window after approval</h3>
          <p id="customer-payment-window-help" className="mt-1 break-words text-sm text-white/65">
            How long a customer has to complete payment after you approve their booking. If payment
            is not completed within this time, the payment link expires and the booking is not
            confirmed.
          </p>
          <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
            <label className="block min-w-0 text-sm text-white/70">
              Window
              <select
                value={paymentWindowDraft}
                onChange={(event) => setPaymentWindowDraft(event.target.value)}
                className={`${fieldClass} sm:w-48`}
                aria-describedby="customer-payment-window-help"
                data-customer-payment-window
              >
                {CUSTOMER_PAYMENT_WINDOW_OPTIONS_MINUTES.map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {customerPaymentWindowOptionLabel(minutes)}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              disabled={savingSettings}
              onClick={() => void handleSaveCustomerPaymentWindow()}
              className="min-h-11 w-full rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60 sm:w-auto"
            >
              {savingSettings ? "Saving…" : "Save payment window"}
            </button>
          </div>
          <p className="mt-2 break-words text-xs text-white/45">
            Current value: {customerPaymentWindowOptionLabel(savedPaymentWindowMinutes)}. Changing
            this does not move the deadline already stored on an approved booking. A link is never
            payable after the scheduled pickup time.
          </p>
          {message.startsWith("Customer payment window saved") ? (
            <p className="mt-2 text-sm text-emerald" role="status">
              {message}
            </p>
          ) : null}
        </div>

        <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
          <div className="min-w-0 flex-1">
            <h3 className="text-lg font-bold text-white">Unavailable periods</h3>
            <p className="mt-1 break-words text-sm text-white/65">
              Choose what happens during each window (Europe/London): Request only lets customers
              send a booking request. No availability blocks pay and requests — they must pick
              another time. Expired periods stop blocking automatically.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              setEditingId(null);
              setDraft(EMPTY_DRAFT);
              setShowAdd(true);
            }}
            className="min-h-11 w-full shrink-0 rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy sm:w-auto"
          >
            Add unavailable period
          </button>
        </div>

        {editorOpen ? (
          <div className="mt-4 w-full min-w-0 max-w-full rounded-xl border border-white/10 bg-navy/60 p-3 sm:p-4">
            <p className="text-sm font-semibold text-white">
              {editingId ? "Edit unavailable period" : "New unavailable period"}
            </p>
            <fieldset className="mt-4 min-w-0" data-availability-behaviour>
              <legend className="text-base font-bold text-white">Availability behaviour</legend>
              <p className="mt-1 text-sm text-white/65">
                Selected now:{" "}
                <span className="font-semibold text-white">
                  {ownerUnavailablePeriodModeLabel(draft.mode)}
                </span>
                . Choose one before you save.
              </p>
              <div className="mt-3 grid grid-cols-1 gap-3">
                <label
                  className={`flex min-h-14 cursor-pointer items-start gap-3 rounded-xl border p-3.5 ${
                    draft.mode === "request_only"
                      ? "border-amber-300 bg-amber-500/15 ring-2 ring-amber-300/40"
                      : "border-white/15 bg-navy/40"
                  }`}
                >
                  <input
                    type="radio"
                    name="unavailable-period-mode"
                    value="request_only"
                    checked={draft.mode === "request_only"}
                    onChange={() => setDraft((d) => ({ ...d, mode: "request_only" }))}
                    className="mt-1 h-5 w-5 shrink-0 accent-amber-400"
                  />
                  <span className="min-w-0">
                    <span className="block text-base font-bold text-white">Request only</span>
                    <span className="mt-0.5 block text-sm leading-relaxed text-white/75">
                      Customer may send a booking request.
                    </span>
                  </span>
                </label>
                <label
                  className={`flex min-h-14 cursor-pointer items-start gap-3 rounded-xl border p-3.5 ${
                    draft.mode === "no_availability"
                      ? "border-red-300 bg-red-500/15 ring-2 ring-red-300/40"
                      : "border-white/15 bg-navy/40"
                  }`}
                >
                  <input
                    type="radio"
                    name="unavailable-period-mode"
                    value="no_availability"
                    checked={draft.mode === "no_availability"}
                    onChange={() => setDraft((d) => ({ ...d, mode: "no_availability" }))}
                    className="mt-1 h-5 w-5 shrink-0 accent-red-400"
                  />
                  <span className="min-w-0">
                    <span className="block text-base font-bold text-white">No availability</span>
                    <span className="mt-0.5 block text-sm leading-relaxed text-white/75">
                      Customers cannot book this period.
                    </span>
                  </span>
                </label>
              </div>
            </fieldset>
            <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block min-w-0 text-sm text-white/70">
                From (date)
                <input
                  type="date"
                  value={draft.startDate}
                  onChange={(event) => setDraft((d) => ({ ...d, startDate: event.target.value }))}
                  className={fieldClass}
                />
              </label>
              <label className="block min-w-0 text-sm text-white/70">
                From (time)
                <input
                  type="time"
                  value={draft.startTime}
                  onChange={(event) => setDraft((d) => ({ ...d, startTime: event.target.value }))}
                  className={fieldClass}
                />
              </label>
              <label className="block min-w-0 text-sm text-white/70">
                Until (date)
                <input
                  type="date"
                  value={draft.endDate}
                  onChange={(event) => setDraft((d) => ({ ...d, endDate: event.target.value }))}
                  className={fieldClass}
                />
              </label>
              <label className="block min-w-0 text-sm text-white/70">
                Until (time)
                <input
                  type="time"
                  value={draft.endTime}
                  onChange={(event) => setDraft((d) => ({ ...d, endTime: event.target.value }))}
                  className={fieldClass}
                />
              </label>
            </div>
            <label className="mt-3 block min-w-0 text-sm text-white/70">
              Private Owner note (optional — never shown to customers)
              <input
                type="text"
                value={draft.note}
                maxLength={280}
                onChange={(event) => setDraft((d) => ({ ...d, note: event.target.value }))}
                placeholder="e.g. Sleep / MOT / holiday"
                className={fieldClass}
              />
            </label>
            <p className="mt-2 break-words text-xs text-white/45">
              Start inclusive · End exclusive (e.g. 00:30→08:00 blocks 00:30–07:59; 08:00 is normal
              SumUp).
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                disabled={savingSettings}
                onClick={() => void handleSavePeriod()}
                className="min-h-11 w-full rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60 sm:w-auto"
              >
                {savingSettings ? "Saving…" : editingId ? "Save changes" : "Save period"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowAdd(false);
                  setEditingId(null);
                  setDraft(EMPTY_DRAFT);
                }}
                className="min-h-11 w-full rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white/70 sm:w-auto"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {sortedPeriods.length === 0 ? (
          <p className="mt-4 break-words text-sm text-white/55">
            No unavailable periods — customers can pay online for any future pickup.
          </p>
        ) : (
          <ul className="mt-4 w-full min-w-0 space-y-3">
            {sortedPeriods.map((period) => {
              return (
                <li
                  key={period.id}
                  className="w-full min-w-0 max-w-full rounded-xl border border-emerald/25 bg-navy/50 p-3"
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <p className="break-words text-sm font-bold text-white">
                        {formatUnavailablePeriodRangeLabel(period)}
                      </p>
                      <p
                        data-period-mode={
                          period.mode === "no_availability" ? "no_availability" : "request_only"
                        }
                        data-period-mode-label={ownerUnavailablePeriodModeLabel(period.mode)}
                        className={`mt-2 inline-flex rounded-lg px-2.5 py-1 text-xs font-bold uppercase tracking-wide ${
                          period.mode === "no_availability"
                            ? "bg-red-500/20 text-red-100 ring-1 ring-red-300/40"
                            : "bg-amber-500/20 text-amber-100 ring-1 ring-amber-300/40"
                        }`}
                      >
                        {ownerUnavailablePeriodModeLabel(period.mode)}
                      </p>
                      <p className="mt-1 text-xs text-white/50">Active</p>
                      {period.note ? (
                        <p className="mt-2 break-words text-xs text-white/55">Note: {period.note}</p>
                      ) : null}
                    </div>
                    <div className="flex w-full shrink-0 flex-wrap gap-2 sm:w-auto">
                      <button
                        type="button"
                        disabled={savingSettings}
                        onClick={() => {
                          setShowAdd(false);
                          setEditingId(period.id);
                          setDraft(draftFromPeriod(period));
                        }}
                        className="min-h-11 min-w-[5.5rem] flex-1 rounded-xl border border-white/15 px-3 py-2 text-sm font-semibold text-white hover:border-white/30 sm:flex-none"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        disabled={savingSettings}
                        onClick={() => void handleDeletePeriod(period.id)}
                        className="min-h-11 min-w-[5.5rem] flex-1 rounded-xl border border-red-400/40 bg-red-500/15 px-3 py-2 text-sm font-semibold text-red-100 disabled:opacity-60 sm:flex-none"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <p className="mt-3 text-xs text-white/45">
          Expired one-off periods stay saved and are hidden here. Weekly rules above stay until you delete them.
        </p>
      </div>
  );

  if (section === "manage") {
    return (
      <section className="w-full min-w-0 max-w-full rounded-2xl border border-white/10 bg-navy/70 p-4">
        {manageControls}
      </section>
    );
  }

  return (
    <section className="mb-8 w-full min-w-0 max-w-full rounded-2xl border border-amber-400/25 bg-navy/70 p-4 sm:p-5">
      <div className="rounded-xl border border-white/10 bg-navy/50 p-3">
        <p className="text-sm font-semibold text-white">Booking availability</p>
        <p className="mt-1 text-sm text-white/65">
          Short-notice hours and unavailable periods are managed on the Availability tab.
        </p>
        <button
          type="button"
          onClick={() => onManageAvailability?.()}
          className="mt-3 min-h-12 w-full rounded-xl bg-emerald px-4 text-sm font-bold text-navy"
        >
          Manage booking availability
        </button>
      </div>
      <OwnerSaveQuoteSettings ownerKey={ownerKey} settings={bookingSettings} onSaved={applySettings} fieldClass={fieldClass} />
      <OwnerCardBalanceDepositSettings ownerKey={ownerKey} settings={bookingSettings} onSaved={applySettings} />
      <OwnerPostJourneyRequestSettings
        ownerKey={ownerKey}
        settings={bookingSettings}
        onSaved={applySettings}
        fieldClass={fieldClass}
      />
      <OwnerDepositCashSettings
        ownerKey={ownerKey}
        settings={bookingSettings}
        onSaved={applySettings}
        fieldClass={fieldClass}
      />

      <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold uppercase tracking-wider text-amber-200">
            Short-notice requests
          </p>
          <p className="mt-1 break-words text-sm text-white/65">
            {`Journeys inside the ${savedNoticeHours}-hour notice window, plus unavailable-period requests — awaiting your decision before payment.`}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="min-h-11 w-full shrink-0 rounded-xl border border-white/15 px-3 py-2 text-sm font-semibold text-white hover:border-white/30 sm:w-auto"
        >
          Refresh
        </button>
      </div>

      {error ? <p className="mt-3 text-sm text-red-300">{error}</p> : null}
      {message ? <p className="mt-3 text-sm text-emerald">{message}</p> : null}

      {loading ? (
        <p className="mt-4 text-sm text-white/55">Loading short-notice requests…</p>
      ) : bookings.length === 0 ? (
        <p className="mt-4 text-sm text-white/55">No open short-notice requests.</p>
      ) : (
        <ul className="mt-4 space-y-3">
          {bookings.map((booking) => {
            const busy = busyRef === booking.reference;
            const service = vehicleServiceLabel(booking.booking.vehicle);
            const links = payLinks[booking.reference];
            const payUrl =
              links?.payUrl ||
              (booking.status === "SHORT_NOTICE_APPROVED"
                ? securePayUrlForBooking(booking)
                : "");
            const whatsappPayUrl =
              links?.whatsappPayUrl ||
              (payUrl ? whatsappShareUrl(booking, payUrl) : "");
            const expanded = isExpanded(booking.reference);
            const requestedDate =
              booking.originalRequestedDate ?? booking.booking.tripDate;
            const requestedTime =
              booking.originalRequestedTime ?? booking.booking.tripTime;
            const displayDate =
              booking.status === "SHORT_NOTICE_ALTERNATIVE_OFFERED" && booking.offeredDate
                ? booking.offeredDate
                : booking.booking.tripDate;
            const displayTime =
              booking.status === "SHORT_NOTICE_ALTERNATIVE_OFFERED" && booking.offeredTime
                ? booking.offeredTime
                : booking.booking.tripTime;
            return (
              <li
                key={booking.reference}
                className="rounded-2xl border border-white/10 bg-navy/60 p-3 sm:p-4"
              >
                {!expanded ? (
                  <button
                    type="button"
                    onClick={() => toggleExpanded(booking.reference)}
                    className="flex w-full flex-col gap-1 overflow-x-hidden rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-emerald"
                    data-owner-sn-card="collapsed"
                  >
                    <p className="break-words text-base font-bold text-white sm:text-lg">
                      {booking.booking.customerName}
                      <span className="font-semibold text-white/85">
                        {" "}
                        — {booking.amountLabel.replace(/\.00$/, "")}
                      </span>
                    </p>
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-amber-200/90">
                      {hasLuggageCapacityHold(booking.holdReasons)
                        ? LUGGAGE_CAPACITY_OWNER_REASON
                        : "Short-notice request"}
                    </p>
                    <p className="text-[11px] font-semibold tracking-wider text-white/70">
                      {ownerFacingStatusLabel(booking)}
                    </p>
                    <ShortNoticeDeadlineLine booking={booking} nowMs={nowMs} />
                    <OwnerPaymentDueLine booking={booking} nowMs={nowMs} />
                    {booking.status === "SHORT_NOTICE_ALTERNATIVE_OFFERED" ? (
                      <>
                        <p className="text-sm text-white/70">
                          Requested:{" "}
                          {formatCompactTripWhen(requestedDate, requestedTime)}
                        </p>
                        <p className="text-sm text-white/70">
                          Offered:{" "}
                          <span className="font-semibold text-emerald">
                            {formatCompactTripWhen(
                              booking.offeredDate || displayDate,
                              booking.offeredTime || displayTime,
                            )}
                          </span>
                        </p>
                      </>
                    ) : (
                      <p className="text-sm text-white/70">
                        {formatCompactTripWhen(displayDate, displayTime)}
                      </p>
                    )}
                    <p className="truncate text-sm text-white/60">
                      {truncateLabel(booking.booking.pickupLabel)} →{" "}
                      {truncateLabel(booking.booking.dropoffLabel)}
                    </p>
                    <span className="mt-1 text-sm font-semibold text-emerald">
                      View / Manage ▼
                    </span>
                  </button>
                ) : (
                  <>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-lg font-bold text-white">
                      {booking.booking.customerName}
                    </p>
                    <p className="mt-1 break-words text-sm text-white/65">
                      {booking.reference} · {booking.amountLabel} · {service}
                    </p>
                    {booking.cardHold?.authorisedAt &&
                    !booking.cardHold.releasedAt &&
                    !booking.cardHold.capturedAt ? (
                      <p className="mt-1 text-xs font-semibold text-emerald">
                        💳 Card held for {booking.amountLabel} — Approve charges it and confirms the booking
                      </p>
                    ) : booking.cardHold && !booking.cardHold.authorisedAt && !booking.cardHold.releasedAt ? (
                      <p className="mt-1 text-xs text-white/60">
                        Card hold requested — customer hasn&apos;t authorised it yet
                      </p>
                    ) : null}
                    <p className="mt-1 text-xs font-semibold uppercase tracking-wider text-amber-200">
                      {hasLuggageCapacityHold(booking.holdReasons)
                        ? LUGGAGE_CAPACITY_OWNER_REASON
                        : "Short-notice request"}
                    </p>
                    <p className="mt-0.5 text-xs uppercase tracking-wider text-amber-200/90">
                      {ownerFacingStatusLabel(booking)}
                    </p>
                    <ShortNoticeDeadlineLine booking={booking} nowMs={nowMs} />
                    <OwnerPaymentDueLine booking={booking} nowMs={nowMs} />
                  </div>
                  <button
                    type="button"
                    onClick={() => toggleExpanded(booking.reference)}
                    className="min-h-11 shrink-0 rounded-xl border border-white/15 px-3 py-1.5 text-sm font-semibold text-white/80"
                    data-owner-sn-card="expanded-toggle"
                  >
                    View / Manage ▲
                  </button>
                </div>
                <dl className="mt-4 grid gap-2 text-sm text-white/70 sm:grid-cols-2">
                  <div>
                    <dt className="text-white/40">Customer name</dt>
                    <dd>{booking.booking.customerName}</dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Customer mobile</dt>
                    <dd>{booking.booking.mobileNumber}</dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Customer email</dt>
                    <dd className="break-all">{booking.booking.customerEmail}</dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Pickup address</dt>
                    <dd className="break-words">{booking.booking.pickupLabel}</dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Destination</dt>
                    <dd className="break-words">{booking.booking.dropoffLabel}</dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Airport / direction</dt>
                    <dd>
                      {booking.booking.airportCode || booking.booking.tripLabel || "—"}
                      {booking.booking.isAirportTrip ? " · Airport transfer" : ""}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Requested pickup date</dt>
                    <dd>{requestedDate}</dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Requested pickup time</dt>
                    <dd>{requestedTime}</dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Time remaining until pickup</dt>
                    <dd>
                      {formatHoursUntilPickupLabel(
                        booking.booking.tripDate,
                        booking.booking.tripTime,
                      ) ?? "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Passenger count</dt>
                    <dd>{booking.booking.passengers}</dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Large bags</dt>
                    <dd>
                      {formatOwnerLargeBagsLabel(booking.booking.suitcases, {
                        suitcasesExact: booking.booking.suitcasesExact,
                      })}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Vehicle</dt>
                    <dd className="font-semibold text-white">
                      {vehicleCustomerLabel(booking.booking.vehicle) || service}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Flight number</dt>
                    <dd>{booking.booking.flightNumber || "—"}</dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Quoted journey price</dt>
                    <dd className="font-semibold text-white">{booking.amountLabel}</dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Reason held</dt>
                    <dd className="font-semibold text-amber-100">
                      {ownerHoldReasonLabel(booking.holdReasons)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Payment status</dt>
                    <dd>{paymentStatusLabel(booking)}</dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Request / booking status</dt>
                    <dd>{statusLabel(booking.status, booking)}</dd>
                  </div>
                  <div>
                    <dt className="text-white/40">Return</dt>
                    <dd>
                      {booking.booking.returnJourney
                        ? `${booking.booking.returnDate || "—"} · ${booking.booking.returnTime || "—"}`
                        : "No"}
                    </dd>
                  </div>
                </dl>

                {booking.status === "SHORT_NOTICE_AWAITING_APPROVAL" || booking.status === "SHORT_NOTICE_ALTERNATIVE_OFFERED" ? (
                  <OwnerFareRecommendation ownerKey={ownerKey} source="short_notice" reference={booking.reference} revision={booking.status} onDemand />
                ) : null}

                {booking.customerResponseNote ? (
                  <div className="mt-4 rounded-xl border border-sky-400/30 bg-sky-400/10 p-3 text-sm">
                    <p className="text-xs font-semibold uppercase tracking-wider text-sky-200">
                      Customer message
                    </p>
                    <p className="mt-1 whitespace-pre-wrap break-words text-white">
                      {booking.customerResponseNote}
                    </p>
                  </div>
                ) : null}

                {booking.status === "SHORT_NOTICE_ALTERNATIVE_OFFERED" ||
                booking.originalRequestedDate ? (
                  <div className="mt-4 space-y-1 rounded-xl border border-amber-400/25 bg-amber-400/10 p-3 text-sm">
                    <p className="text-xs font-semibold uppercase tracking-wider text-amber-200">
                      Alternative time offer
                    </p>
                    <p className="text-white/80">
                      Requested:{" "}
                      <span className="font-semibold text-white">
                        {requestedDate} · {requestedTime}
                      </span>
                    </p>
                    {booking.offeredDate && booking.offeredTime ? (
                      <p className="text-white/80">
                        Offered:{" "}
                        <span className="font-semibold text-emerald">
                          {booking.offeredDate} · {booking.offeredTime}
                        </span>
                      </p>
                    ) : null}
                    {booking.status === "SHORT_NOTICE_ALTERNATIVE_OFFERED" ? (
                      <p className="text-xs uppercase tracking-wider text-amber-200/90">
                        Status: AWAITING CUSTOMER RESPONSE
                      </p>
                    ) : null}
                  </div>
                ) : null}

                {booking.status === "SHORT_NOTICE_AWAITING_APPROVAL" &&
                shortNoticeResponseCountdown(booking, nowMs)?.expired ? (
                  <p className="mt-4 text-sm font-semibold text-amber-100" role="status">
                    Expired — not confirmed. This request can no longer be accepted.
                  </p>
                ) : booking.status === "SHORT_NOTICE_AWAITING_APPROVAL" ? (
                  <div className="mt-4 space-y-3">
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        aria-label={`Approve this short-notice booking request for ${booking.amountLabel}`}
                        onClick={() => {
                          setConfirmDeclineRef(null);
                          setConfirmApproveRef(booking.reference);
                        }}
                        className="min-h-11 rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60"
                      >
                        {busy ? "Working…" : "Approve"}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        aria-label="Offer alternative pickup time"
                        onClick={() =>
                          patchOfferDraft(booking.reference, {
                            open: !offerDraftFor(booking.reference).open,
                            offeredDate:
                              offerDraftFor(booking.reference).offeredDate ||
                              booking.booking.tripDate,
                            offeredTime:
                              offerDraftFor(booking.reference).offeredTime || "",
                          })
                        }
                        className="min-h-11 rounded-xl border border-amber-300/40 bg-amber-400/15 px-4 py-2.5 text-sm font-semibold text-amber-100 disabled:opacity-60"
                      >
                        Offer alternative time
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        aria-label="Decline this short-notice booking request"
                        onClick={() => {
                          setConfirmApproveRef(null);
                          setConfirmDeclineRef(booking.reference);
                        }}
                        className="min-h-11 rounded-xl border border-red-400/40 bg-red-500/15 px-4 py-2.5 text-sm font-semibold text-red-100 disabled:opacity-60"
                      >
                        Decline
                      </button>
                    </div>
                    {confirmApproveRef === booking.reference ? (
                      <div
                        className="rounded-xl border border-emerald/30 bg-emerald/10 p-3"
                        role="dialog"
                        aria-labelledby={`approve-short-notice-${booking.reference}`}
                      >
                        <p
                          id={`approve-short-notice-${booking.reference}`}
                          className="text-sm font-semibold text-white"
                        >
                          Approve this short-notice booking request for {booking.amountLabel}?
                        </p>
                        <p className="mt-1 text-xs text-white/65">
                          This sends a payment link. The booking is confirmed only after the customer
                          pays.
                        </p>
                        <div className="mt-3 flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setConfirmApproveRef(null)}
                            className="min-h-11 rounded-xl border border-white/15 px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
                          >
                            Go back
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setConfirmApproveRef(null);
                              void handleApprove(booking);
                            }}
                            className="min-h-11 rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60"
                          >
                            {busy ? "Working…" : "Confirm approve"}
                          </button>
                        </div>
                      </div>
                    ) : null}
                    {confirmDeclineRef === booking.reference ? (
                      <div
                        className="rounded-xl border border-red-400/30 bg-red-500/10 p-3"
                        role="dialog"
                        aria-labelledby={`decline-short-notice-${booking.reference}`}
                      >
                        <p
                          id={`decline-short-notice-${booking.reference}`}
                          className="text-sm font-semibold text-white"
                        >
                          Decline this short-notice booking request?
                        </p>
                        <p className="mt-1 text-xs text-white/65">
                          No payment will be taken. This is not a cancellation of a confirmed booking.
                        </p>
                        <div className="mt-3 flex flex-wrap gap-2">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setConfirmDeclineRef(null)}
                            className="min-h-11 rounded-xl border border-white/15 px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
                          >
                            Go back
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => {
                              setConfirmDeclineRef(null);
                              void handleDecline(booking);
                            }}
                            className="min-h-11 rounded-xl border border-red-400/40 bg-red-500/15 px-4 py-2.5 text-sm font-semibold text-red-100 disabled:opacity-60"
                          >
                            {busy ? "Working…" : "Confirm decline"}
                          </button>
                        </div>
                      </div>
                    ) : null}
                    {offerDraftFor(booking.reference).open ? (
                      <div className="rounded-xl border border-white/10 bg-navy/50 p-3">
                        <p className="text-sm font-semibold text-white">
                          Offer alternative pickup
                        </p>
                        <p className="mt-1 text-sm text-white/70">
                          Original requested: {requestedDate} · {requestedTime}
                        </p>
                        <p className="mt-1 text-xs text-white/55">
                          Fare stays {booking.amountLabel} — weekend/Bank Holiday does not change
                          the price.
                        </p>
                        <div className="mt-3 grid gap-3 sm:grid-cols-2">
                          <label className="block text-sm text-white/70">
                            Alternative date
                            <input
                              type="date"
                              value={offerDraftFor(booking.reference).offeredDate}
                              onChange={(event) =>
                                patchOfferDraft(booking.reference, {
                                  offeredDate: event.target.value,
                                })
                              }
                              className={fieldClass}
                            />
                          </label>
                          <label className="block text-sm text-white/70">
                            Alternative time
                            <input
                              type="time"
                              value={offerDraftFor(booking.reference).offeredTime}
                              onChange={(event) =>
                                patchOfferDraft(booking.reference, {
                                  offeredTime: event.target.value,
                                })
                              }
                              className={fieldClass}
                            />
                          </label>
                        </div>
                        <label className="mt-3 block text-sm text-white/70">
                          Optional note to customer
                          <input
                            type="text"
                            maxLength={500}
                            value={offerDraftFor(booking.reference).ownerNote}
                            onChange={(event) =>
                              patchOfferDraft(booking.reference, {
                                ownerNote: event.target.value,
                              })
                            }
                            className={fieldClass}
                            placeholder="e.g. We can collect you at 3pm instead"
                          />
                        </label>
                        {confirmOfferRef === booking.reference ? (
                          <div
                            className="mt-3 rounded-xl border border-amber-300/40 bg-amber-400/10 p-3"
                            role="dialog"
                            aria-labelledby={`offer-short-notice-${booking.reference}`}
                          >
                            <p
                              id={`offer-short-notice-${booking.reference}`}
                              className="text-sm font-semibold text-white"
                            >
                              Send this alternative pickup time?
                            </p>
                            <p className="mt-2 text-sm text-white/80">
                              Original requested time: {requestedTime}
                            </p>
                            <p className="text-sm text-white/80">
                              Proposed time: {offerDraftFor(booking.reference).offeredTime || "—"}
                            </p>
                            <p className="text-sm text-white/80">
                              Proposed date: {offerDraftFor(booking.reference).offeredDate || "—"}
                            </p>
                            <p className="text-sm text-white/80">
                              Quoted price: {booking.amountLabel}
                            </p>
                            <div className="mt-3 flex flex-wrap gap-2">
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => setConfirmOfferRef(null)}
                                className="min-h-11 rounded-xl border border-white/15 px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
                              >
                                Go back
                              </button>
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => {
                                  setConfirmOfferRef(null);
                                  void handleOfferAlternative(booking);
                                }}
                                className="min-h-11 rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60"
                              >
                                {busy ? "Sending…" : "Send alternative-time email"}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setConfirmOfferRef(booking.reference)}
                            className="mt-3 min-h-11 rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60"
                          >
                            Review and send
                          </button>
                        )}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {booking.status === "SHORT_NOTICE_ALTERNATIVE_OFFERED" ? (
                  <div className="mt-4 space-y-3">
                    <p
                      className={`text-xs font-semibold ${
                        booking.alternativeTimeEmailSentAt
                          ? "text-emerald"
                          : "text-amber-200/90"
                      }`}
                    >
                      {booking.alternativeTimeEmailSentAt
                        ? "Alternative-time email sent"
                        : "Alternative-time email not sent"}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleResendAlternativeEmail(booking)}
                        className="min-h-11 rounded-xl border border-white/15 px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
                      >
                        {busy ? "Working…" : "Resend alternative-time email"}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          patchOfferDraft(booking.reference, {
                            open: true,
                            offeredDate:
                              booking.offeredDate || booking.booking.tripDate,
                            offeredTime: booking.offeredTime || "",
                            ownerNote: booking.offeredNote || "",
                          })
                        }
                        className="min-h-11 rounded-xl border border-amber-300/40 bg-amber-400/15 px-4 py-2 text-sm font-semibold text-amber-100 disabled:opacity-60"
                      >
                        Change offered time
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleWithdrawOffer(booking)}
                        className="min-h-11 rounded-xl border border-white/15 px-4 py-2 text-sm font-semibold text-white/80 disabled:opacity-60"
                      >
                        Withdraw offer
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        aria-label="Decline this short-notice booking request"
                        onClick={() => setConfirmDeclineRef(booking.reference)}
                        className="min-h-11 rounded-xl border border-red-400/40 bg-red-500/15 px-4 py-2 text-sm font-semibold text-red-100 disabled:opacity-60"
                      >
                        Decline
                      </button>
                    </div>
                    {offerDraftFor(booking.reference).open ? (
                      <div className="rounded-xl border border-white/10 bg-navy/50 p-3">
                        <p className="text-sm font-semibold text-white">Change offered time</p>
                        <div className="mt-3 grid gap-3 sm:grid-cols-2">
                          <label className="block text-sm text-white/70">
                            Alternative date
                            <input
                              type="date"
                              value={offerDraftFor(booking.reference).offeredDate}
                              onChange={(event) =>
                                patchOfferDraft(booking.reference, {
                                  offeredDate: event.target.value,
                                })
                              }
                              className={fieldClass}
                            />
                          </label>
                          <label className="block text-sm text-white/70">
                            Alternative time
                            <input
                              type="time"
                              value={offerDraftFor(booking.reference).offeredTime}
                              onChange={(event) =>
                                patchOfferDraft(booking.reference, {
                                  offeredTime: event.target.value,
                                })
                              }
                              className={fieldClass}
                            />
                          </label>
                        </div>
                        <label className="mt-3 block text-sm text-white/70">
                          Optional note to customer
                          <input
                            type="text"
                            maxLength={500}
                            value={offerDraftFor(booking.reference).ownerNote}
                            onChange={(event) =>
                              patchOfferDraft(booking.reference, {
                                ownerNote: event.target.value,
                              })
                            }
                            className={fieldClass}
                          />
                        </label>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleOfferAlternative(booking)}
                          className="mt-3 min-h-11 rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60"
                        >
                          {busy ? "Updating…" : "Update offered time & email customer"}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {confirmDeclineRef === booking.reference &&
                booking.status !== "SHORT_NOTICE_AWAITING_APPROVAL" ? (
                  <div
                    className="mt-4 rounded-xl border border-red-400/30 bg-red-500/10 p-3"
                    role="dialog"
                    aria-labelledby={`decline-short-notice-open-${booking.reference}`}
                  >
                    <p
                      id={`decline-short-notice-open-${booking.reference}`}
                      className="text-sm font-semibold text-white"
                    >
                      Decline this short-notice booking request?
                    </p>
                    <p className="mt-1 text-xs text-white/65">
                      No payment will be taken. This is not a cancellation of a confirmed booking.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmDeclineRef(null)}
                        className="min-h-11 rounded-xl border border-white/15 px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
                      >
                        Go back
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setConfirmDeclineRef(null);
                          void handleDecline(booking);
                        }}
                        className="min-h-11 rounded-xl border border-red-400/40 bg-red-500/15 px-4 py-2.5 text-sm font-semibold text-red-100 disabled:opacity-60"
                      >
                        {busy ? "Working…" : "Confirm decline"}
                      </button>
                    </div>
                  </div>
                ) : null}

                {booking.status === "SHORT_NOTICE_APPROVED" || links ? (
                  <div className="mt-4 space-y-2 rounded-xl border border-emerald/25 bg-emerald/10 p-3">
                    <p className="text-sm font-semibold text-emerald">Secure payment link</p>
                    {payUrl ? (
                      <p className="break-all text-xs text-white/70">{payUrl}</p>
                    ) : (
                      <p className="text-xs text-white/55">
                        Payment uses the secure token saved on this booking.
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2">
                      {payUrl ? (
                        <button
                          type="button"
                          onClick={() => void copyPayUrl(payUrl)}
                          className="min-h-11 rounded-xl border border-white/15 px-4 py-2 text-sm font-semibold text-white"
                        >
                          Copy pay link
                        </button>
                      ) : null}
                      {whatsappPayUrl ? (
                        <a
                          href={whatsappPayUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex min-h-11 items-center rounded-xl bg-emerald px-4 py-2 text-sm font-bold text-navy"
                        >
                          Share on WhatsApp
                        </a>
                      ) : null}
                    </div>
                    <p
                      className={`text-xs font-semibold ${
                        booking.paymentLinkEmailSentAt
                          ? "text-emerald"
                          : "text-amber-200/90"
                      }`}
                      data-payment-email-status
                    >
                      {booking.paymentLinkEmailSentAt
                        ? "Payment email sent"
                        : "Payment email not sent"}
                    </p>
                    {booking.status === "SHORT_NOTICE_APPROVED" ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleResendPaymentEmail(booking)}
                        className="min-h-11 rounded-xl border border-white/15 px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
                      >
                        {busy ? "Working…" : "Resend payment email"}
                      </button>
                    ) : null}
                  </div>
                ) : null}

                <div className="mt-4 border-t border-white/10 pt-3">
                  {confirmRemoveRef === booking.reference ? (
                    <div className="rounded-xl border border-amber-400/30 bg-amber-400/10 p-3">
                      <p className="text-sm font-semibold text-amber-100">
                        Remove this booking from the Owner Dashboard?
                      </p>
                      <p className="mt-2 text-xs text-white/65">
                        This will remove it from your active dashboard but retain the booking record
                        and history for audit purposes. No refund, SumUp change, or customer email.
                      </p>
                      <div className="mt-3 flex flex-wrap gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setConfirmRemoveRef(null)}
                          className="min-h-11 rounded-xl border border-white/15 px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleRemoveFromDashboard(booking)}
                          className="min-h-11 rounded-xl border border-red-400/40 bg-red-500/15 px-4 py-2 text-sm font-semibold text-red-100 disabled:opacity-60"
                        >
                          {busy ? "Removing…" : "Yes — remove"}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirmRemoveRef(booking.reference)}
                      className="min-h-11 rounded-xl border border-white/15 px-4 py-2 text-sm font-semibold text-white/70 disabled:opacity-60"
                    >
                      Remove from dashboard
                    </button>
                  )}
                </div>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <div className="mt-6 rounded-xl border border-white/10 bg-navy/50 p-3 sm:p-4">
        <button
          type="button"
          onClick={() => setShowArchived((open) => !open)}
          className="flex w-full items-center justify-between gap-3 text-left"
        >
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-white/45">
              Archived / Removed bookings
            </p>
            <p className="mt-1 text-sm text-white/65">
              Soft-removed, declined, or expired short-notice requests — records kept for audit
              {archived.length ? ` · ${archived.length}` : ""}
            </p>
          </div>
          <span className="shrink-0 text-sm font-semibold text-emerald">
            {showArchived ? "▲ Hide" : "▼ Show"}
          </span>
        </button>

        {showArchived ? (
          archived.length === 0 ? (
            <p className="mt-4 text-sm text-white/55">No archived short-notice bookings.</p>
          ) : (
            <ul className="mt-4 space-y-3">
              {archived.map((booking) => {
                const busy = busyRef === booking.reference;
                const expanded = isArchivedExpanded(booking.reference);
                const canRestore = Boolean(
                  booking.removedFromDashboardAt &&
                    (booking.status === "SHORT_NOTICE_AWAITING_APPROVAL" ||
                      booking.status === "SHORT_NOTICE_ALTERNATIVE_OFFERED" ||
                      booking.status === "SHORT_NOTICE_APPROVED"),
                );
                const requestedDate =
                  booking.originalRequestedDate ?? booking.booking.tripDate;
                const requestedTime =
                  booking.originalRequestedTime ?? booking.booking.tripTime;
                return (
                  <li
                    key={`archived-${booking.reference}`}
                    className="rounded-2xl border border-white/10 bg-navy/60 p-3 sm:p-4"
                  >
                    {!expanded ? (
                      <button
                        type="button"
                        onClick={() => toggleArchivedExpanded(booking.reference)}
                        className="flex w-full flex-col gap-1 overflow-x-hidden rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-emerald"
                      >
                        <p className="break-words text-base font-bold text-white">
                          {booking.booking.customerName}
                          <span className="font-semibold text-white/85">
                            {" "}
                            — {booking.amountLabel.replace(/\.00$/, "")}
                          </span>
                        </p>
                        <p className="text-[11px] font-semibold uppercase tracking-wider text-white/50">
                          {statusLabel(booking.status, booking)}
                          {booking.removedFromDashboardAt ? " · REMOVED" : ""}
                        </p>
                        <p className="text-sm text-white/70">
                          {formatCompactTripWhen(
                            booking.booking.tripDate,
                            booking.booking.tripTime,
                          )}
                        </p>
                        <p className="truncate text-sm text-white/60">
                          {truncateLabel(booking.booking.pickupLabel)} →{" "}
                          {truncateLabel(booking.booking.dropoffLabel)}
                        </p>
                        <span className="mt-1 text-sm font-semibold text-emerald">
                          View / Manage ▼
                        </span>
                      </button>
                    ) : (
                      <div className="space-y-3">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <p className="break-words text-lg font-bold text-white">
                              {booking.booking.customerName}
                            </p>
                            <p className="mt-1 text-sm text-white/65">
                              {booking.reference} · {booking.amountLabel}
                            </p>
                            <p className="mt-1 text-xs uppercase tracking-wider text-white/50">
                              {statusLabel(booking.status, booking)}
                              {booking.removedFromDashboardAt ? " · Removed from dashboard" : ""}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => toggleArchivedExpanded(booking.reference)}
                            className="min-h-11 shrink-0 rounded-xl border border-white/15 px-3 py-1.5 text-sm font-semibold text-white/80"
                          >
                            View / Manage ▲
                          </button>
                        </div>
                        <dl className="grid gap-2 text-sm text-white/70 sm:grid-cols-2">
                          <div>
                            <dt className="text-white/40">Pickup</dt>
                            <dd className="break-words">{booking.booking.pickupLabel}</dd>
                          </div>
                          <div>
                            <dt className="text-white/40">Destination</dt>
                            <dd className="break-words">{booking.booking.dropoffLabel}</dd>
                          </div>
                          <div>
                            <dt className="text-white/40">Pickup date/time</dt>
                            <dd>
                              {booking.booking.tripDate} · {booking.booking.tripTime}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-white/40">Email</dt>
                            <dd className="break-all">{booking.booking.customerEmail}</dd>
                          </div>
                        </dl>
                        {booking.originalRequestedDate ? (
                          <p className="text-sm text-white/65">
                            Originally requested: {requestedDate} · {requestedTime}
                            {booking.offeredDate
                              ? ` · Offered: ${booking.offeredDate} · ${booking.offeredTime}`
                              : ""}
                          </p>
                        ) : null}
                        {booking.customerResponseNote ? (
                          <div className="rounded-xl border border-sky-400/30 bg-sky-400/10 p-3 text-sm">
                            <p className="text-xs font-semibold uppercase tracking-wider text-sky-200">
                              Customer message
                            </p>
                            <p className="mt-1 whitespace-pre-wrap break-words text-white">
                              {booking.customerResponseNote}
                            </p>
                          </div>
                        ) : null}
                        {canRestore ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleRestoreToDashboard(booking)}
                            className="min-h-11 rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60"
                          >
                            {busy ? "Restoring…" : "Restore to dashboard"}
                          </button>
                        ) : (
                          <p className="text-xs text-white/45">
                            History only — retained for audit. Not permanently deleted.
                          </p>
                        )}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )
        ) : null}
      </div>
    </section>
  );
}
