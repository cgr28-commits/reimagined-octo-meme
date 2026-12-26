"use client";
import { matchServedAirportCode } from "../../shared/served-airports";
import { isExecutiveVehicle } from "../../shared/executive-vehicle";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  assignedDriverDisplay,
  formatDisplayTripDate,
  isOwnerOperationalTestBooking,
  londonYmd,
  journeyStatusLabel,
  nextUnfinishedSortKey,
  OWNER_PRIMARY_JOURNEY_BUTTON_LABELS,
  ownerPrimaryJourneyConfirmCopy,
  ownerUpcomingPrimaryJourneyActions,
  type OwnerPrimaryJourneyAction,
} from "../../shared/upcoming-jobs";
import {
  expandOwnerBookingJobLegs,
  expandOwnerPaidBookingLegs,
  formatOwnerOpsMoney,
  groupCompletedDaysByMonth,
  groupCompletedJobsByDate,
  groupFutureJobsByDate,
  selectAwaitingPaymentItems,
  selectJobsForDate,
  selectTodayCompletedLegs,
  selectTodayUpcomingLegs,
  type OwnerJourneyLeg,
  type OwnerOpsLeg,
} from "../../shared/owner-dashboard-ops";
import {
  activeLegPickupLabel,
  buildArrivedPickupWhatsAppLink,
  buildArrivedPickupWhatsAppMessage,
  isAirportPickupLabel,
  toWhatsAppDigits,
} from "../../shared/arrival-whatsapp";
import { buildGoogleReviewRequestWhatsAppMessage } from "../../shared/booking-notifications";
import { googleReviewRequestChannels } from "../../shared/google-review-channels";
import { isUsableMailbox } from "../../shared/owner-email-copy";
import {
  activeLegDublinArrivalTerminal,
  dublinArrivalTerminalLabel,
  isDublinAirportCode,
} from "../../shared/dublin-arrival-terminal";
import { formatUkInstant } from "../../shared/uk-time";
import { remainingCashDueGbp } from "../../shared/deposit-cash";
import { formatGbpAmount } from "../../shared/gbp";
import { whatsAppHrefForMobile } from "../../shared/journey-tip";
import {
  ownerReopenStatusLabel,
  proposedStatusBeforeCompletion,
  type JourneyStatus,
} from "../../shared/tracking";
import { formatAirportAccessOptionDashboardValue } from "../../shared/express-drop-off";
import OwnerEditBookingModal from "@/components/OwnerEditBookingModal";
import OwnerCancelRefundModal from "@/components/OwnerCancelRefundModal";
import {
  validateOwnerBookingAds,
  fetchOwnerPaidBooking,
  fetchOwnerPaidBookings,
  fetchOwnerPendingCheckouts,
  fetchRefundDiagnostics,
  fetchTrackingDiagnostic,
  finalizePaidCheckoutRecovery,
  markPaidBookingCashCollected,
  resendPaidBookingConfirmation,
  sendMeetGreetEmailNow,
  sendManualReturnOfferNow,
  reopenOwnerJob,
  sendOwnerReviewRequest,
  sendUpdatedBookingConfirmation,
  type OwnerPaidBookingSummary,
  type OwnerPendingCheckoutSummary,
  type OwnerReviewRequestSummary,
  type RefundDiagnosticsReport,
  type TrackingDiagnosticReport,
} from "@/lib/paid-bookings-api";
import { isApiNotApprovedError, ownerGoogleAdsPaidConversionLabel } from "@/lib/google-ads-owner-status";
import { fetchOwnerBookingJobs } from "@/lib/booking-jobs-api";
import type { BookingJobRecord } from "../../shared/booking-job";
import type { RefundIssueResponse } from "@/lib/refund-api";
import RefundProgressNote, { REFUND_NOTE_COLOURS } from "@/components/RefundProgressNote";
import { markBookingRefundedExternally, refundSentLabel } from "@/lib/refund-api";
import { refundProgressLabel } from "../../shared/refund-status";
import {
  ensurePaidBookingTracking,
  postJourneyAction,
  postDriverLocation,
  type JourneyAction,
} from "@/lib/tracking-api";
import {
  canMarkExternalRefund,
  isOperationallyCancelled,
  remainingRefundableBalance,
  roundGbp,
} from "../../shared/refund-ops";
import { ownerManualReturnOfferUi } from "../../shared/return-offer";
import {
  ownerCustomerBookingMessage,
  ownerCustomerContactActions,
  ownerCustomerEmailHref,
  resolveOwnerDisplayedLegNav,
} from "../../shared/owner-job-actions";
import {
  OwnerCustomerCallWhatsApp,
  OwnerWazeAddressLink,
} from "@/components/OwnerJobNavActions";

export type OwnerPaidBookingsMode = "day" | "past" | "admin";

type OwnerPaidBookingsPanelProps = {
  ownerKey: string;
  mode?: OwnerPaidBookingsMode;
  /** London calendar day (YYYY-MM-DD). Day mode defaults to today. */
  selectedDate?: string;
  onSelectedDateChange?: (date: string) => void;
  /** "Quote again": open Personal Quotes with this customer's details filled in. */
  onQuoteAgain?: (booking: OwnerPaidBookingSummary) => void;
};

function formatJobsDayTitle(date: string): string {
  const parsed = new Date(`${date}T12:00:00Z`);
  const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "UTC" }).format(parsed);
  const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", timeZone: "UTC" }).format(parsed);
  const month = new Intl.DateTimeFormat("en-GB", { month: "long", timeZone: "UTC" }).format(parsed);
  return `${weekday} ${day} ${month}`;
}

const OWNER_JOBS_PAST_CAP_DAYS = 120;
const OWNER_JOBS_PAST_PAGE_DAYS = 31;

function reviewStatusLabel(
  status: OwnerReviewRequestSummary["status"] | undefined,
  dueAt?: string,
  lastError?: string,
): string {
  // A deliberate "not sent" (the customer said no, or automation was stopped) says so, not "Failed".
  if (status === "failed" && lastError?.startsWith("Not sent:")) return lastError;
  switch (status) {
    case "scheduled":
      return dueAt ? `Scheduled for ${formatUkInstant(dueAt)}` : "Scheduled";
    case "handed_over":
      return "With the Email Centre — check its delivery status there before resending";
    case "sent":
      return "Sent";
    case "failed":
      return "Failed";
    default:
      return "Not scheduled";
  }
}

function reviewOwnerCopyLabel(ownerBccSent: boolean | undefined): string | null {
  if (ownerBccSent === true) return "Owner copy included";
  if (ownerBccSent === false) {
    return "Customer email was sent. Owner BCC copy was not sent.";
  }
  return null;
}

function formatArrivedPickupHhMm(iso?: string): string {
  if (!iso?.trim()) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

function arrivalNotificationLabel(booking: OwnerPaidBookingSummary): string {
  const status = booking.arrivalNotificationStatus;
  if (status === "sent") {
    const via =
      booking.arrivalNotificationProvider === "email"
        ? "Email"
        : booking.arrivalNotificationProvider === "sms"
          ? "SMS"
          : booking.arrivalNotificationProvider === "whatsapp"
            ? "WhatsApp"
            : booking.arrivalNotificationProvider
              ? String(booking.arrivalNotificationProvider)
              : "Email";
    return `Sent via ${via}`;
  }
  if (status === "queued") return "Queued — awaiting delivery";
  if (status === "failed") return "Failed";
  // Only show "Not configured" when the Worker recorded that no provider could send.
  if (status === "not_configured") return "Not configured";
  if (status === "skipped") return "Skipped";
  // No Arrived at Pickup attempt yet — Resend may still be available.
  if (!booking.arrivedPickupAt) return "Not sent yet";
  return "Pending";
}

function paymentStatusLabel(booking: OwnerPaidBookingSummary): string {
  const progress = refundProgressLabel(booking.refundProgress);
  if (progress) return progress;
  switch (booking.status) {
    case "refunded":
      return "Refunded + cancelled";
    case "refunded_active":
      return "Fully refunded (active)";
    case "partially_refunded":
      return "Partially refunded";
    case "cancelled":
      return "Cancelled";
    default:
      return "Paid";
  }
}

function openWhatsAppDeepLink(href: string) {
  const opened = window.open(href, "_blank", "noopener,noreferrer");
  if (!opened) {
    window.location.assign(href);
  }
}

/** Prefer booking mobile; tolerate legacy empty/whitespace. */
function bookingCustomerMobile(booking: OwnerPaidBookingSummary): string {
  return booking.mobileNumber?.trim() || "";
}

function openArrivalWhatsAppForBooking(
  booking: OwnerPaidBookingSummary,
  serverMessage?: string,
): "opened" | "no_mobile" {
  const mobile = bookingCustomerMobile(booking);
  if (!mobile) return "no_mobile";

  const pickupLabel = activeLegPickupLabel(booking);
  const message =
    serverMessage?.trim() ||
    buildArrivedPickupWhatsAppMessage({
      customerName: booking.customerName,
      isAirportPickup: isAirportPickupLabel(pickupLabel),
      pickupLabel,
      airportCode: booking.airportCode ?? booking.expressDropOffAirport,
      airportAccessOption: booking.airportAccessOption,
      expressDropOffSelected: booking.expressDropOffSelected,
      expressDropOffAirport: booking.expressDropOffAirport,
      expressDropOffFee: booking.expressDropOffFee,
      dublinArrivalTerminal: activeLegDublinArrivalTerminal(booking),
      authenticatedRole: "owner",
    });
  openWhatsAppDeepLink(buildArrivedPickupWhatsAppLink(mobile, message));
  return "opened";
}

function openReviewWhatsAppForBooking(
  booking: OwnerPaidBookingSummary,
): "opened" | "no_mobile" {
  const mobile = bookingCustomerMobile(booking);
  if (!toWhatsAppDigits(mobile)) return "no_mobile";
  const message = buildGoogleReviewRequestWhatsAppMessage({
    customerName: booking.customerName,
  });
  openWhatsAppDeepLink(buildArrivedPickupWhatsAppLink(mobile, message));
  return "opened";
}

function sortByTripDateTime(a: OwnerPaidBookingSummary, b: OwnerPaidBookingSummary): number {
  return nextUnfinishedSortKey(a).localeCompare(nextUnfinishedSortKey(b));
}

function yesNo(value: boolean | undefined): string {
  if (value === true) return "YES";
  if (value === false) return "NO";
  return "—";
}

function moneyGbp(amount: number | undefined | null): string {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return "—";
  return `£${roundGbp(amount).toFixed(2)}`;
}

function RefundDiagnosticView({ report }: { report: RefundDiagnosticsReport }) {
  const latest = report.latestRefundOperation;
  return (
    <div className="mt-3 rounded-xl border border-amber-400/25 bg-amber-500/10 p-3">
      <p className="text-sm font-semibold text-amber-100">Refund diagnostics (read-only)</p>
      <p className="mt-1 text-xs text-amber-100/70">
        Owner-only. No access keys, SumUp API keys, or card details are shown.
      </p>
      <dl className="mt-3 grid gap-2 text-xs text-white/80 sm:grid-cols-2">
        <div>
          <dt className="text-white/40">REFUND_COORDINATOR configured</dt>
          <dd className="mt-0.5 font-semibold text-white">
            {yesNo(report.coordinatorConfigured)}
          </dd>
        </div>
        <div>
          <dt className="text-white/40">SumUp secrets present</dt>
          <dd className="mt-0.5 font-semibold text-white">{yesNo(report.sumUpConfigured)}</dd>
        </div>
        <div>
          <dt className="text-white/40">Payment reference</dt>
          <dd className="mt-0.5 break-all font-mono text-white">{report.paymentReference}</dd>
        </div>
        <div>
          <dt className="text-white/40">SumUp transaction ID</dt>
          <dd className="mt-0.5 break-all font-mono text-white">
            {report.transactionId || "—"}
          </dd>
        </div>
        <div>
          <dt className="text-white/40">Original amount</dt>
          <dd className="mt-0.5 text-white">{moneyGbp(report.originalAmount)}</dd>
        </div>
        <div>
          <dt className="text-white/40">Refunded amount</dt>
          <dd className="mt-0.5 text-white">{moneyGbp(report.amountRefunded)}</dd>
        </div>
        <div>
          <dt className="text-white/40">Remaining refundable</dt>
          <dd className="mt-0.5 text-white">{moneyGbp(report.remainingRefundable)}</dd>
        </div>
        <div>
          <dt className="text-white/40">Operational / payment / combined</dt>
          <dd className="mt-0.5 text-white">
            {report.operationalStatus || "—"} / {report.paymentStatus || "—"} /{" "}
            {report.combinedStatus || "—"}
          </dd>
        </div>
        <div>
          <dt className="text-white/40">Calendar events / tracking token</dt>
          <dd className="mt-0.5 text-white">
            {report.calendarEventCount ?? 0} / {yesNo(report.trackingTokenPresent)}
          </dd>
        </div>
        <div>
          <dt className="text-white/40">Refund history entries</dt>
          <dd className="mt-0.5 text-white">{report.refundHistoryCount ?? 0}</dd>
        </div>
        {latest ? (
          <>
            <div className="sm:col-span-2">
              <dt className="text-white/40">Latest refund operation</dt>
              <dd className="mt-0.5 whitespace-pre-wrap font-mono text-[11px] text-white/75">
                {[
                  `auditId: ${latest.auditId}`,
                  `operationState: ${latest.operationState}`,
                  `actionKind: ${latest.actionKind ?? "—"}`,
                  `refundAmount: ${moneyGbp(latest.refundAmount)}`,
                  `cumulative: ${moneyGbp(latest.cumulativeRefundedAmount)}`,
                  `remaining: ${moneyGbp(latest.remainingBalance)}`,
                  `cancelBooking: ${latest.cancelBooking}`,
                  `sumUpStatus: ${latest.sumUpStatus ?? "—"}`,
                  `customerEmail: ${latest.customerEmailStatus}`,
                  `ownerEmail: ${latest.ownerEmailStatus}`,
                  `requestedAt: ${latest.requestedAt}`,
                  `processorAcceptedAt: ${latest.processorAcceptedAt ?? "—"}`,
                  `completedAt: ${latest.completedAt ?? "—"}`,
                  latest.failureDetail ? `failureDetail: ${latest.failureDetail}` : null,
                ]
                  .filter(Boolean)
                  .join("\n")}
              </dd>
            </div>
          </>
        ) : (
          <div className="sm:col-span-2">
            <dt className="text-white/40">Latest refund operation</dt>
            <dd className="mt-0.5 text-white/60">No refund audit entries yet.</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

function TrackingDiagnosticView({ report }: { report: TrackingDiagnosticReport }) {
  const events = report.journeyEvents;
  return (
    <div className="mt-4 rounded-xl border border-white/10 bg-black/25 p-4">
      <p className="text-xs font-semibold uppercase tracking-wider text-emerald">
        Tracking diagnostic (read-only)
      </p>
      <p className="mt-1 text-xs text-white/45">
        Owner-authenticated lookup. No journey data was changed. Secrets are never returned.
      </p>
      <dl className="mt-3 grid gap-2 text-sm text-white/75 sm:grid-cols-2">
        <div>
          <dt className="text-white/40">Session found</dt>
          <dd className="font-semibold text-white">{yesNo(report.sessionFound)}</dd>
        </div>
        <div>
          <dt className="text-white/40">Session ID</dt>
          <dd className="break-all font-mono text-xs text-white/85">
            {report.sessionId || "—"}
          </dd>
        </div>
        <div>
          <dt className="text-white/40">GPS points</dt>
          <dd>{report.sessionFound ? String(report.gpsPointCount ?? 0) : "—"}</dd>
        </div>
        <div>
          <dt className="text-white/40">Route reconstructable</dt>
          <dd>{yesNo(report.routeReconstructable)}</dd>
        </div>
        <div>
          <dt className="text-white/40">First point</dt>
          <dd>{report.firstPointAt || "—"}</dd>
        </div>
        <div>
          <dt className="text-white/40">Last point</dt>
          <dd>{report.lastPointAt || "—"}</dd>
        </div>
        <div>
          <dt className="text-white/40">Tracking start</dt>
          <dd>{report.trackingStartedAt || events?.trackingStartedAt || "—"}</dd>
        </div>
        <div>
          <dt className="text-white/40">Tracking stop</dt>
          <dd>{report.trackingStoppedAt || events?.trackingStoppedAt || "—"}</dd>
        </div>
        <div>
          <dt className="text-white/40">Lat/Lng stored</dt>
          <dd>{yesNo(report.fieldsStored?.latitudeLongitude)}</dd>
        </div>
        <div>
          <dt className="text-white/40">Accuracy / speed / heading</dt>
          <dd>
            {yesNo(report.fieldsStored?.accuracyMeters)} /{" "}
            {yesNo(report.fieldsStored?.speedMps)} /{" "}
            {yesNo(report.fieldsStored?.headingDegrees)}
          </dd>
        </div>
        <div>
          <dt className="text-white/40">Payment ref linked</dt>
          <dd>{yesNo(report.paymentReferenceLinked ?? report.paidBookingFound)}</dd>
        </div>
        <div>
          <dt className="text-white/40">Customer sees historical trail</dt>
          <dd>{yesNo(report.customerSeesHistoricalRoute)}</dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-white/40">Storage</dt>
          <dd>
            {report.storage
              ? `${report.storage.location} (${report.storage.binding}) — DO: ${yesNo(report.storage.durableObject)}, D1: ${yesNo(report.storage.d1)}`
              : "—"}
          </dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-white/40">Retention</dt>
          <dd>
            {report.retention
              ? `Job ~${report.retention.trackingJobTtlDays}d · GPS history ~${report.retention.gpsHistoryTtlDays}d · GPS session ~${report.retention.gpsSessionTtlHours}h`
              : "—"}
          </dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-white/40">Journey events</dt>
          <dd className="mt-1 whitespace-pre-wrap font-mono text-xs text-white/70">
            {events
              ? [
                  `status: ${events.journeyStatus}`,
                  `sharingActive: ${events.sharingActive}`,
                  `trackingStartedAt: ${events.trackingStartedAt ?? "—"}`,
                  `arrivedPickupAt: ${events.arrivedPickupAt ?? "—"}`,
                  `journeyStartedAt: ${events.journeyStartedAt ?? "—"}`,
                  `arrivedDestinationAt: ${events.arrivedDestinationAt ?? "—"}`,
                  `journeyCompletedAt: ${events.journeyCompletedAt ?? "—"}`,
                  `trackingStoppedAt: ${events.trackingStoppedAt ?? "—"}`,
                ].join("\n")
              : "—"}
          </dd>
        </div>
      </dl>
    </div>
  );
}

function displayedLegMilestones(
  booking: OwnerPaidBookingSummary,
  leg: OwnerJourneyLeg,
) {
  const snapshot = leg === "return" ? booking.returnLeg : booking.outboundLeg;
  if (snapshot) {
    return {
      token: snapshot.token || "",
      trackingStartedAt: snapshot.trackingStartedAt,
      arrivedPickupAt: snapshot.arrivedPickupAt,
      journeyStartedAt: snapshot.journeyStartedAt,
      arrivedDestinationAt: snapshot.arrivedDestinationAt,
    };
  }
  if (leg === "return") {
    return { token: booking.returnTrackingToken || "" };
  }
  return {
    token: booking.outboundTrackingToken || booking.trackingToken || "",
    trackingStartedAt: booking.trackingStartedAt,
    arrivedPickupAt: booking.arrivedPickupAt,
    journeyStartedAt: booking.journeyStartedAt,
    arrivedDestinationAt: booking.arrivedDestinationAt,
  };
}

export default function OwnerPaidBookingsPanel({
  ownerKey,
  mode = "day",
  selectedDate,
  onSelectedDateChange,
  onQuoteAgain,
}: OwnerPaidBookingsPanelProps) {
  const [bookings, setBookings] = useState<OwnerPaidBookingSummary[]>([]);
  const [gpsJob, setGpsJob] = useState<{ token: string; sessionToken?: string } | null>(null);
  useEffect(() => {
    if (!gpsJob || !navigator.geolocation) return;
    let disposed = false;
    let inFlight = false;
    let confirmed = false;
    const sendPosition = async (position: GeolocationPosition) => {
      if (disposed || inFlight) return;
      inFlight = true;
      try {
        const result = await postDriverLocation(ownerKey, gpsJob.token, position.coords.latitude, position.coords.longitude, { sessionToken: gpsJob.sessionToken, accuracy: position.coords.accuracy });
        if (!disposed && result.stored && !confirmed) { confirmed = true; setMessage("GPS received by the tracking server. Keep this page open; locking the phone or switching apps may pause updates."); }
      } catch (error) { if (!disposed) setError(error instanceof Error ? error.message : "GPS upload failed"); }
      finally { inFlight = false; }
    };
    const geoError = (error: GeolocationPositionError) => { if (!disposed) setError(`GPS unavailable: ${error.message}`); };
    const options = { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 };
    const watch = navigator.geolocation.watchPosition(sendPosition, geoError, options);
    const heartbeat = window.setInterval(() => navigator.geolocation.getCurrentPosition(sendPosition, geoError, options), 20000);
    return () => { disposed = true; window.clearInterval(heartbeat); navigator.geolocation.clearWatch(watch); };
  }, [gpsJob, ownerKey]);
  const [pending, setPending] = useState<OwnerPendingCheckoutSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busyRef, setBusyRef] = useState("");
  const [recovering, setRecovering] = useState(false);
  const [diagnostics, setDiagnostics] = useState<Record<string, TrackingDiagnosticReport>>({});
  const [refundDiagnostics, setRefundDiagnostics] = useState<
    Record<string, RefundDiagnosticsReport>
  >({});
  const [diagnosticBusyRef, setDiagnosticBusyRef] = useState("");
  const [refundDiagBusyRef, setRefundDiagBusyRef] = useState("");
  const [bookingJobs, setBookingJobs] = useState<BookingJobRecord[]>([]);
  const [editingBooking, setEditingBooking] = useState<OwnerPaidBookingSummary | null>(null);
  const [offerUpdatedConfirmationRef, setOfferUpdatedConfirmationRef] = useState<string | null>(null);
  const [fareAdjustMessage, setFareAdjustMessage] = useState("");
  const [refundConfirmRef, setRefundConfirmRef] = useState<string | null>(null);
  const [externalRefundConfirmRef, setExternalRefundConfirmRef] = useState<string | null>(null);
  /** Two-stage confirm for primary journey CTAs — no side-effects until Confirm. */
  const [journeyConfirm, setJourneyConfirm] = useState<{
    paymentReference: string;
    action: OwnerPrimaryJourneyAction;
    completeStage?: "warn" | "tip";
  } | null>(null);
  const [reopenConfirm, setReopenConfirm] = useState<{
    paymentReference: string;
    trackingToken: string;
    displayLeg: OwnerJourneyLeg;
  } | null>(null);
  const [pastBookings, setPastBookings] = useState<OwnerPaidBookingSummary[]>([]);
  const [pastDaysLoaded, setPastDaysLoaded] = useState(0);
  const [pastLoading, setPastLoading] = useState(false);
  const [pastMonth, setPastMonth] = useState("all");
  const [pastQuery, setPastQuery] = useState("");
  const [pastSearchHit, setPastSearchHit] = useState<OwnerPaidBookingSummary | null>(null);
  const [pastSearchError, setPastSearchError] = useState("");

  const loadPast = useCallback(async (days: number) => {
    const pastDays = Math.min(Math.max(days, 1), OWNER_JOBS_PAST_CAP_DAYS);
    setPastLoading(true);
    setError("");
    try {
      const next = await fetchOwnerPaidBookings(ownerKey, {
        mode: "upcoming",
        pastDays,
        futureDays: 1,
        limit: 250,
      });
      setPastBookings(next);
      setPastDaysLoaded(pastDays);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load past jobs");
    } finally {
      setPastLoading(false);
    }
  }, [ownerKey]);

  const todayYmd = londonYmd();
  const activeDate =
    selectedDate && /^\d{4}-\d{2}-\d{2}$/.test(selectedDate) ? selectedDate : todayYmd;

  const loadVersion = useRef(0);
  const onWayWhatsAppOpened = useRef<Set<string>>(new Set());
  /** Opens WhatsApp with the personal "on my way" message, once per job; never blocks the status update. */
  function openOnTheWayWhatsAppForBooking(booking: OwnerPaidBookingSummary, token: string, message?: string) {
    const mobile = bookingCustomerMobile(booking);
    if (!message?.trim() || !mobile || onWayWhatsAppOpened.current.has(token)) return;
    onWayWhatsAppOpened.current.add(token);
    try {
      window.open(buildArrivedPickupWhatsAppLink(mobile, message.trim()), "_blank", "noopener,noreferrer");
    } catch {
      /* status and automated notifications are unaffected */
    }
  }
  const load = useCallback(async () => {
    if (mode === "past") return;
    const version = ++loadVersion.current;
    setLoading(true);
    setError("");
    try {
      const [nextBookings, nextPending, nextJobs] = await Promise.all([
        fetchOwnerPaidBookings(ownerKey, mode === "day"
          ? { mode: "range", from: activeDate, to: activeDate, limit: 400 }
          : { mode: "upcoming", pastDays: 0, futureDays: 120, limit: 250 }),
        mode === "admin"
          ? fetchOwnerPendingCheckouts(ownerKey, { limit: 40 }).catch(
              () => [] as OwnerPendingCheckoutSummary[],
            )
          : Promise.resolve([] as OwnerPendingCheckoutSummary[]),
        fetchOwnerBookingJobs(ownerKey).catch(() => [] as BookingJobRecord[]),
      ]);
      if (version !== loadVersion.current) return;
      setBookings(nextBookings);
      setPending(nextPending);
      setBookingJobs(nextJobs);
      if (pastDaysLoaded > 0) {
        const past = await fetchOwnerPaidBookings(ownerKey, {
          mode: "upcoming",
          pastDays: pastDaysLoaded,
          futureDays: 1,
          limit: 250,
        });
        if (version === loadVersion.current) setPastBookings(past);
      }
    } catch (err) {
      if (version === loadVersion.current) setError(err instanceof Error ? err.message : "Failed to load paid bookings");
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  }, [ownerKey, pastDaysLoaded, mode, activeDate]);

  useEffect(() => {
    if (mode === "past") return;
    void load();
  }, [load, mode]);

  useEffect(() => {
    if (mode !== "past" || pastDaysLoaded > 0) return;
    void loadPast(OWNER_JOBS_PAST_PAGE_DAYS);
  }, [mode, pastDaysLoaded, loadPast]);

  const operationalBookings = useMemo(
    () => bookings.filter((booking) => !isOwnerOperationalTestBooking(booking)),
    [bookings],
  );

  const paidLegs = useMemo(
    () => operationalBookings.flatMap(expandOwnerPaidBookingLegs),
    [operationalBookings],
  );
  const bookingJobLegs = useMemo(
    () => bookingJobs.flatMap(expandOwnerBookingJobLegs),
    [bookingJobs],
  );
  const allOpsLegs = useMemo(
    () => [...paidLegs, ...bookingJobLegs],
    [paidLegs, bookingJobLegs],
  );
  const dayLegs = useMemo(
    () => selectJobsForDate(allOpsLegs, activeDate),
    [allOpsLegs, activeDate],
  );
  const todayUpcoming = useMemo(() => selectTodayUpcomingLegs(allOpsLegs), [allOpsLegs]);
  const todayCompleted = useMemo(() => selectTodayCompletedLegs(paidLegs), [paidLegs]);
  const futureGroups = useMemo(() => groupFutureJobsByDate(allOpsLegs), [allOpsLegs]);
  const completedHistory = useMemo(() => groupCompletedJobsByDate(paidLegs), [paidLegs]);
  const pastOperational = useMemo(
    () => pastBookings.filter((booking) => !isOwnerOperationalTestBooking(booking)),
    [pastBookings],
  );
  const pastLegs = useMemo(
    () => pastOperational.flatMap(expandOwnerPaidBookingLegs),
    [pastOperational],
  );
  const pastHistory = useMemo(() => {
    const today = londonYmd();
    return groupCompletedJobsByDate(pastLegs).filter((group) => group.date < today);
  }, [pastLegs]);
  const pastMonths = useMemo(() => groupCompletedDaysByMonth(pastHistory), [pastHistory]);
  const visiblePastMonths = useMemo(
    () => (pastMonth === "all" ? pastMonths : pastMonths.filter((month) => month.key === pastMonth)),
    [pastMonths, pastMonth],
  );
  const awaitingPaymentItems = useMemo(
    () =>
      selectAwaitingPaymentItems({
        paidBookings: operationalBookings,
        bookingJobs,
      }),
    [operationalBookings, bookingJobs],
  );

  /** Compact ops list: money still owed back / retry-required refunds. */
  const refundsPending = useMemo(
    () =>
      operationalBookings
        .filter(
          (booking) =>
            typeof booking.refundDueAmount === "number" && booking.refundDueAmount > 0,
        )
        .slice()
        .sort(sortByTripDateTime),
    [operationalBookings],
  );

  const [todayCompletedOpen, setTodayCompletedOpen] = useState(false);
  const [awaitingOpen, setAwaitingOpen] = useState(false);
  const [futureOpenDates, setFutureOpenDates] = useState<Record<string, boolean>>({});
  const [historyOpenDates, setHistoryOpenDates] = useState<Record<string, boolean>>({});
  const [openPastMonths, setOpenPastMonths] = useState<Record<string, boolean>>({});

  async function searchPastBooking() {
    const ref = pastQuery.trim();
    setPastSearchError("");
    setPastSearchHit(null);
    if (!ref) return;
    try {
      const found = await fetchOwnerPaidBooking(ownerKey, ref);
      if (!found) {
        setPastSearchError("No booking found for that reference.");
        return;
      }
      setPastSearchHit(found);
    } catch (err) {
      setPastSearchError(err instanceof Error ? err.message : "Could not find that booking");
    }
  }

  function toggleDateOpen(
    setter: (value: Record<string, boolean> | ((current: Record<string, boolean>) => Record<string, boolean>)) => void,
    day: string,
  ) {
    setter((current) => ({ ...current, [day]: !current[day] }));
  }

  const bookingsByRef = useMemo(() => {
    const map = new Map<string, OwnerPaidBookingSummary>();
    for (const booking of operationalBookings) {
      map.set(booking.paymentReference, booking);
    }
    for (const booking of pastOperational) {
      map.set(booking.paymentReference, booking);
    }
    return map;
  }, [operationalBookings, pastOperational]);

  const bookingJobsById = useMemo(() => {
    const map = new Map<string, BookingJobRecord>();
    for (const job of bookingJobs) {
      map.set(job.id, job);
    }
    return map;
  }, [bookingJobs]);
  async function handleMarkCashCollected(booking: OwnerPaidBookingSummary, collected: boolean) {
    setBusyRef(booking.paymentReference);
    setError("");
    setMessage("");
    try {
      await markPaidBookingCashCollected({ ownerKey }, booking.paymentReference, collected);
      setMessage(
        collected
          ? `Marked cash collected for ${booking.customerName}.`
          : `Cleared cash collected for ${booking.customerName}.`,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update cash collected");
    } finally {
      setBusyRef("");
    }
  }

  async function handleSendMeetGreet(booking: OwnerPaidBookingSummary, leg: "outbound" | "return") {
    if (!window.confirm(`Send the Add Meet & Greet email to ${booking.customerEmail} for booking ${booking.paymentReference}? The secure purchase link uses your dashboard price.`)) return;
    setBusyRef(booking.paymentReference); setError(""); setMessage("");
    try {
      const result = await sendMeetGreetEmailNow(ownerKey, booking.paymentReference, leg);
      setMessage(result.sent ? `Meet & Greet email sent to ${booking.customerEmail}.` : "The Meet & Greet email has already been sent for this collection. No duplicate was sent.");
    } catch (err) { setError(err instanceof Error ? err.message : "Could not send Meet & Greet email"); }
    finally { setBusyRef(""); }
  }

  async function handleResend(booking: OwnerPaidBookingSummary) {
    setBusyRef(booking.paymentReference);
    setError("");
    setMessage("");
    try {
      const result = await resendPaidBookingConfirmation(ownerKey, booking.paymentReference);
      if (!result.customerEmailSent && result.customerEmailQueued) {
        setMessage(`Booking confirmation queued for ${result.customerEmail} — awaiting delivery.`);
        return;
      }
      if (!result.customerEmailSent) {
        throw new Error(result.customerEmailError || "Booking confirmation could not be sent");
      }
      setMessage(
        `Booking confirmation resent to ${result.customerEmail}${
          result.ownerEmailSent ? " (owner copy sent too)" : ""
        }.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not resend booking confirmation");
    } finally {
      setBusyRef("");
    }
  }

  function openBookingRequest(jobId: string) {
    const hash = `#owner-booking-job-${jobId}`;
    if (window.location.hash === hash) {
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    } else {
      window.location.hash = hash;
    }
  }

  async function handleSendReturnOfferNow(booking: OwnerPaidBookingSummary) {
    const email = booking.customerEmail?.trim() || "the customer";
    const alreadySent = Boolean(
      booking.returnOffer?.sentAt ||
        String(booking.returnOffer?.status || "").toUpperCase() === "SENT" ||
        booking.returnOffer?.redeemed,
    );
    const confirmText = alreadySent
      ? `A 5% Return Journey Offer was already sent${
          booking.returnOffer?.sentAt ? ` (${formatUkInstant(booking.returnOffer.sentAt)})` : ""
        } to ${email}.\n\nThe system will not silently create a second offer. Continue only to re-check the existing send?`
      : `Send the 5% Return Journey Offer email to ${email} now?\n\nThis uses the same secure return-booking link as the automatic offer. It will not send a second copy later.`;
    if (!window.confirm(confirmText)) {
      return;
    }
    setBusyRef(booking.paymentReference);
    setError("");
    setMessage("");
    try {
      const result = await sendManualReturnOfferNow(ownerKey, booking.paymentReference);
      if (result.returnOffer) {
        setBookings((current) =>
          current.map((entry) =>
            entry.paymentReference === booking.paymentReference
              ? { ...entry, returnOffer: result.returnOffer }
              : entry,
          ),
        );
      }
      if (!result.ok) {
        if (result.reason === "offer_already_sent") {
          setMessage("5% Return Journey Offer was already sent. A second offer was not created.");
          return;
        }
        throw new Error(result.error || "Return offer could not be sent");
      }
      setMessage(
        result.customerEmail
          ? `5% Return Journey Offer sent to ${result.customerEmail}.`
          : "5% Return Journey Offer sent.",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send return offer");
    } finally {
      setBusyRef("");
    }
  }

  async function handleSendUpdatedConfirmation(booking: OwnerPaidBookingSummary) {
    setBusyRef(booking.paymentReference);
    setError("");
    setMessage("");
    try {
      const result = await sendUpdatedBookingConfirmation(ownerKey, booking.paymentReference);
      if (!result.ok) {
        throw new Error(result.error || "Updated confirmation could not be sent");
      }
      setOfferUpdatedConfirmationRef(null);
      setFareAdjustMessage("");
      setMessage(
        result.customerEmail
          ? `Updated booking confirmation resent to ${result.customerEmail}.`
          : "Updated booking confirmation resent.",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send updated confirmation");
    } finally {
      setBusyRef("");
    }
  }

  async function handleReviewRequest(booking: OwnerPaidBookingSummary, forceResend = false) {
    setBusyRef(booking.paymentReference);
    setError("");
    setMessage("");
    try {
      const result = await sendOwnerReviewRequest(ownerKey, {
        paymentReference: booking.paymentReference,
        token: booking.trackingToken,
        forceResend,
      });
      if (result.reviewRequest) {
        setBookings((current) =>
          current.map((entry) =>
            entry.paymentReference === booking.paymentReference
              ? { ...entry, reviewRequest: result.reviewRequest }
              : entry,
          ),
        );
      }
      if (!result.ok) {
        const failReason = result.error || result.reviewRequest?.lastError || "Could not send review request";
        throw new Error(
          result.reviewRequest?.status === "failed" ? `Failed: ${failReason}` : failReason,
        );
      }
      const to = result.customerEmail || booking.customerEmail;
      const viaResend = result.resendId
        ? ` via Resend (${result.resendId})`
        : result.provider === "resend"
          ? " via Resend"
          : "";
      const action = forceResend ? "resent" : "sent";
      const ownerCopy =
        result.ownerBccSent === true
          ? " Owner copy included."
          : result.ownerBccSent === false
            ? " Customer email was sent. Owner BCC copy was not sent."
            : "";
      setMessage(`Email review request ${action} to ${to}${viaResend}.${ownerCopy}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send review request");
    } finally {
      setBusyRef("");
    }
  }

  const [adsValidation, setAdsValidation] = useState<Record<string, string>>({});
  const [adsValidationBusy, setAdsValidationBusy] = useState("");
  async function handleAdsValidation(booking: OwnerPaidBookingSummary) {
    setAdsValidationBusy(booking.paymentReference);
    try {
      const detail = await validateOwnerBookingAds(ownerKey, booking.paymentReference);
      setAdsValidation(current => ({ ...current, [booking.paymentReference]: detail }));
    } catch (err) {
      setAdsValidation(current => ({ ...current, [booking.paymentReference]: err instanceof Error ? err.message : "Validation unavailable" }));
    } finally { setAdsValidationBusy(""); }
  }

  async function handleTrackingDiagnostic(booking: OwnerPaidBookingSummary) {
    setDiagnosticBusyRef(booking.paymentReference);
    setError("");
    try {
      const report = await fetchTrackingDiagnostic(ownerKey, booking.paymentReference);
      setDiagnostics((current) => ({
        ...current,
        [booking.paymentReference]: report,
      }));
      setMessage(
        report.sessionFound
          ? `Tracking diagnostic loaded for ${booking.paymentReference} (${report.gpsPointCount ?? 0} GPS points).`
          : `No tracking session found for ${booking.paymentReference}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load tracking diagnostic");
    } finally {
      setDiagnosticBusyRef("");
    }
  }

  async function handleRefundDiagnostic(booking: OwnerPaidBookingSummary) {
    setRefundDiagBusyRef(booking.paymentReference);
    setError("");
    try {
      const report = await fetchRefundDiagnostics(ownerKey, booking.paymentReference);
      setRefundDiagnostics((current) => ({
        ...current,
        [booking.paymentReference]: report,
      }));
      setMessage(
        report.coordinatorConfigured
          ? `Refund diagnostics loaded for ${booking.paymentReference} (coordinator YES).`
          : `Refund diagnostics loaded — WARNING: REFUND_COORDINATOR not configured.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load refund diagnostics");
    } finally {
      setRefundDiagBusyRef("");
    }
  }

  function onTrackingTokenUpdate(paymentReference: string, token: string, trackUrl: string) {
    setBookings((current) =>
      current.map((entry) =>
        entry.paymentReference === paymentReference
          ? { ...entry, trackingToken: token, trackUrl }
          : entry,
      ),
    );
  }

  async function handleJourneyAction(
    booking: OwnerPaidBookingSummary,
    action: JourneyAction,
    options?: { retryArrivalNotification?: boolean; customerTipped?: boolean },
  ) {
    setBusyRef(booking.paymentReference);
    setError("");
    setMessage("");
    try {
      let token = booking.trackingToken?.trim() ?? "";
      if (!token) {
        const created = await ensurePaidBookingTracking(ownerKey, booking.paymentReference);
        token = created.token;
        onTrackingTokenUpdate(booking.paymentReference, created.token, created.trackUrl);
      }

      const result = await postJourneyAction(ownerKey, token, action, options);
      if (action === "start_tracking") setGpsJob({ token, sessionToken: result.trackingSession?.sessionToken });
      // Driver on the way: open the customer's WhatsApp with the personal prefilled message (once per job).
      if (action === "start_tracking") openOnTheWayWhatsAppForBooking(booking, token, result.customerWhatsAppMessage);
      if (!result.sharingActive) setGpsJob(null);
      setBookings((current) =>
        current.map((entry) =>
          entry.paymentReference === booking.paymentReference
            ? {
                ...entry,
                trackingToken: token,
                trackUrl: result.trackUrl || entry.trackUrl,
                sharingActive: result.sharingActive,
                journeyStatus: result.journeyStatus,
                journeyCompletedAt: result.journeyCompletedAt ?? entry.journeyCompletedAt,
                arrivedPickupAt: result.arrivedPickupAt ?? entry.arrivedPickupAt,
                arrivalNotificationStatus:
                  result.arrivalNotificationStatus ?? entry.arrivalNotificationStatus,
                arrivalNotificationSentAt:
                  result.arrivalNotificationSentAt ?? entry.arrivalNotificationSentAt,
                arrivalNotificationProvider:
                  result.arrivalNotificationProvider ?? entry.arrivalNotificationProvider,
                arrivalNotificationError:
                  result.arrivalNotificationError ?? entry.arrivalNotificationError,
                reviewRequest: result.reviewRequest ?? entry.reviewRequest,
              }
            : entry,
        ),
      );

      if (action === "complete_journey") {
        const review = result.reviewRequest?.dueAt
          ? `Journey completed. Google review request scheduled for ${formatUkInstant(result.reviewRequest.dueAt)}.`
          : "Journey completed. Review request will be scheduled automatically.";
        if (result.tip?.whatsappMessage && result.tip.openWhatsApp) {
          const href = whatsAppHrefForMobile(
            bookingCustomerMobile(booking),
            result.tip.whatsappMessage,
          );
          if (href) {
            openWhatsAppDeepLink(href);
            setMessage(`${review} WhatsApp opened — press Send to message the customer.`);
          } else {
            setMessage(`${review} No customer mobile on this booking for WhatsApp.`);
          }
        } else if (result.idempotent && result.tip) {
          setMessage("Journey already completed. The thank-you message was not opened again.");
        } else {
          setMessage(review);
        }
        // Refresh so Upcoming / Completed split uses both legs' statuses.
        void load();
      } else if (action === "arrived_pickup") {
        const notify =
          result.arrivalNotificationStatus === "sent"
            ? " Customer emailed."
            : result.arrivalNotificationStatus === "queued"
              ? " Customer email queued — awaiting delivery."
            : result.arrivalNotificationStatus === "failed"
              ? " Customer email failed — use Retry Notification."
              : result.arrivalNotificationStatus === "not_configured"
                ? " Arrival email not configured."
                : "";

        const mobile = bookingCustomerMobile(booking);
        const openWhatsApp = !gpsJob && !options?.retryArrivalNotification && Boolean(mobile);
        if (openWhatsApp) {
          openArrivalWhatsAppForBooking(booking, result.customerWhatsAppMessage);
          setMessage(
            result.idempotent
              ? `Already arrived at pickup${result.arrivedPickupAt ? ` (${formatArrivedPickupHhMm(result.arrivedPickupAt)})` : ""}.${notify} WhatsApp opened — press Send to message the customer.`
              : `Arrived at pickup recorded.${notify} WhatsApp opened — press Send to message the customer.`,
          );
        } else if (!mobile && !options?.retryArrivalNotification) {
          setMessage(
            result.idempotent
              ? `Already arrived at pickup.${notify} No customer mobile on this booking for WhatsApp.`
              : `Arrived at pickup recorded.${notify} No customer mobile on this booking for WhatsApp.`,
          );
        } else {
          setMessage(
            options?.retryArrivalNotification
              ? result.arrivalNotificationStatus === "sent"
                ? "Arrival notification resent successfully."
                : `Arrived at pickup recorded.${notify}`
              : result.idempotent
                ? `Already arrived at pickup.${notify}`
                : `Arrived at pickup recorded.${notify}`,
          );
        }
      } else if (action === "start_tracking") {
        const notify =
          result.onTheWayNotificationStatus === "sent"
            ? " Customer emailed (Driver on the way)."
            : result.onTheWayNotificationStatus === "queued"
              ? " On-the-way email queued — awaiting delivery."
            : result.onTheWayNotificationStatus === "failed"
              ? " On-the-way email failed."
              : result.onTheWayNotificationStatus === "not_configured"
                ? " On-the-way email not configured."
                : "";
        setMessage(`Driver on the way recorded.${notify} Waiting for GPS confirmation. Allow precise location and keep this page open for tracking.`);
      } else if (options?.retryArrivalNotification) {
        setMessage(
          result.arrivalNotificationStatus === "sent"
            ? "Arrival notification resent successfully."
            : result.arrivalNotificationStatus === "queued"
              ? "Arrival notification queued — awaiting delivery."
            : result.arrivalNotificationStatus === "failed"
              ? `Retry failed${result.arrivalNotificationError ? `: ${result.arrivalNotificationError}` : "."}`
              : "Arrival notification retry finished.",
        );
      } else {
        setMessage(result.journeyStatusLabel || `Journey updated: ${result.journeyStatus}`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update journey");
    } finally {
      setBusyRef("");
    }
  }

  async function handleReopenJob(booking: OwnerPaidBookingSummary, trackingToken: string) {
    setBusyRef(booking.paymentReference);
    setError("");
    setMessage("");
    try {
      const result = await reopenOwnerJob(ownerKey, {
        paymentReference: booking.paymentReference,
        trackingToken: trackingToken || undefined,
      });
      const review = result.reviewMessage ? ` ${result.reviewMessage}.` : "";
      setMessage(
        result.idempotent
          ? `This job is already open.${review}`
          : `Job reopened by owner. Restored to ${result.restoredStatusLabel}.${review}`,
      );
      setReopenConfirm(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reopen this job");
    } finally {
      setBusyRef("");
    }
  }

  async function handleCancelRefundSuccess(
    result: RefundIssueResponse,
    booking: OwnerPaidBookingSummary,
  ) {
    setRefundConfirmRef(null);
    setExternalRefundConfirmRef(null);
    setBookings((current) =>
      current.map((entry) =>
        entry.paymentReference === booking.paymentReference
          ? {
              ...entry,
              status: (result.status as OwnerPaidBookingSummary["status"]) || entry.status,
              operationalStatus:
                (result.operationalStatus as OwnerPaidBookingSummary["operationalStatus"]) ||
                entry.operationalStatus,
              paymentStatus:
                (result.paymentStatus as OwnerPaidBookingSummary["paymentStatus"]) ||
                entry.paymentStatus,
              amountRefunded:
                typeof result.cumulativeRefunded === "number"
                  ? result.cumulativeRefunded
                  : entry.amountRefunded,
              refundProgress: result.refundProgress ?? entry.refundProgress,
              sharingActive: result.cancelBooking ? false : entry.sharingActive,
              journeyStatus: result.cancelBooking ? "completed" : entry.journeyStatus,
            }
          : entry,
      ),
    );
    const bits = [
      result.alreadyProcessed
        ? "Already processed (idempotent)"
        : result.alreadyRefunded
          ? "Already fully refunded"
          : result.sumUpRefunded === false && (result.refundAmountValue ?? 0) > 0
            ? "Marked refunded externally (no SumUp call)"
            : "Action completed",
      result.refundAmountValue && result.refundAmountValue > 0 && result.sumUpRefunded
        ? refundSentLabel(result)
        : result.sumUpRefunded === false
          ? "no SumUp / payment API"
          : "no SumUp refund",
      result.cancelBooking ? "booking cancelled · journey closed" : "booking remains active",
      result.customerEmailSent ? "customer email sent" : "no customer refund email",
      result.ownerEmailSent ? "owner email sent" : null,
    ].filter(Boolean);
    setMessage(`${booking.paymentReference}: ${bits.join(" · ")}`);
    await load();
  }

  async function handleMarkExternalRefund(booking: OwnerPaidBookingSummary) {
    setBusyRef(booking.paymentReference);
    setError("");
    setMessage("");
    try {
      const result = await markBookingRefundedExternally({
        ownerKey,
        confirmOwnerKey: ownerKey,
        paymentReference: booking.paymentReference,
        trackingToken: booking.trackingToken,
      });
      if (!result.ok) {
        throw new Error(result.error || "Could not mark booking as refunded");
      }
      await handleCancelRefundSuccess(result, booking);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not mark booking as refunded");
      setExternalRefundConfirmRef(null);
    } finally {
      setBusyRef("");
    }
  }

  async function handleRecover(checkoutId?: string) {
    setRecovering(true);
    setError("");
    setMessage("");
    try {
      const result = await finalizePaidCheckoutRecovery(ownerKey, {
        checkoutId,
        preferTestOnePound: true,
      });
      const primary = result.primary ?? result;
      if (!result.ok && !primary.ok) {
        throw new Error(primary.error || result.message || "Recovery did not complete");
      }
      setMessage(
        [
          result.message || `Recovery ${primary.action ?? "done"}`,
          primary.paymentReference ? `ref ${primary.paymentReference}` : "",
          primary.customerEmailSent ? "customer email ok" : "customer email not sent",
          primary.ownerEmailSent ? "bookings@ ok" : "bookings@ not sent",
          primary.calendarLogged ? "calendar ok" : "calendar not logged",
        ]
          .filter(Boolean)
          .join(" · "),
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not recover paid checkout");
    } finally {
      setRecovering(false);
    }
  }

  const needsFinalize = pending.filter((item) => item.needsFinalize);

  function renderJourneyControls(booking: OwnerPaidBookingSummary) {
    const status = booking.journeyStatus || "idle";
    const busy = busyRef === booking.paymentReference;
    const primaryActions = ownerUpcomingPrimaryJourneyActions({
      journeyStatus: booking.journeyStatus,
      sharingActive: booking.sharingActive,
      bookingStatus: booking.status,
    }).map((action) => ({
      action,
      label: OWNER_PRIMARY_JOURNEY_BUTTON_LABELS[action],
    }));

    if (primaryActions.length === 0) {
      return null;
    }

    const pendingConfirm =
      journeyConfirm?.paymentReference === booking.paymentReference
        ? journeyConfirm.action
        : null;

    function primaryButtonClass(action: OwnerPrimaryJourneyAction): string {
      const base =
        "min-h-14 w-full rounded-xl px-4 py-3.5 text-base font-bold transition-colors disabled:opacity-60";
      switch (action) {
        case "start_tracking":
          return `${base} bg-sky-400 text-navy hover:bg-sky-300`;
        case "arrived_pickup":
          return `${base} bg-amber-300 text-navy hover:bg-amber-200`;
        case "complete_journey":
          return `${base} bg-emerald text-navy hover:bg-emerald/90`;
      }
    }

    return (
      <div className="space-y-3" data-owner-primary-journey-controls>
        {status === "arrived_pickup" && booking.arrivedPickupAt ? (
          <p className="text-sm font-semibold text-emerald">
            Driver arrived · {formatArrivedPickupHhMm(booking.arrivedPickupAt)}
          </p>
        ) : null}
        <div className="flex flex-col gap-3.5">
          {primaryActions.map((item) => {
            const confirming = pendingConfirm === item.action;
            const confirmCopy = ownerPrimaryJourneyConfirmCopy(item.action);
            return (
              <div
                key={item.action}
                className="space-y-2"
                data-owner-journey-action-wrap={item.action}
              >
                <button
                  type="button"
                  disabled={busy}
                  data-owner-journey-action={item.action}
                  aria-expanded={confirming}
                  onClick={() => {
                    if (busy) return;
                    setJourneyConfirm((current) =>
                      current?.paymentReference === booking.paymentReference &&
                      current.action === item.action
                        ? null
                        : {
                            paymentReference: booking.paymentReference,
                            action: item.action,
                            ...(item.action === "complete_journey"
                              ? { completeStage: "warn" as const }
                              : {}),
                          },
                    );
                  }}
                  className={primaryButtonClass(item.action)}
                >
                  {busy && confirming ? "Updating…" : item.label}
                </button>
                {confirming ? (
                  item.action === "complete_journey" &&
                  journeyConfirm?.completeStage !== "tip" ? (
                    <div
                      className="rounded-xl border border-white/15 bg-navy/80 p-3"
                      data-owner-complete-warning
                      role="group"
                      aria-label="Complete this job?"
                    >
                      <p className="text-sm font-semibold text-white">Complete this job?</p>
                      <p className="mt-1 text-xs leading-relaxed text-white/65">
                        This marks the journey as completed and may schedule the customer&apos;s
                        review request.
                      </p>
                      <div className="mt-3 flex flex-col gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          data-owner-complete-warning-cancel
                          onClick={() => setJourneyConfirm(null)}
                          className="min-h-11 w-full rounded-xl border border-white/20 px-4 py-2.5 text-sm font-semibold text-white/85 disabled:opacity-60"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          data-owner-complete-warning-confirm
                          onClick={() =>
                            setJourneyConfirm((current) =>
                              current?.paymentReference === booking.paymentReference
                                ? { ...current, completeStage: "tip" }
                                : current,
                            )
                          }
                          className="min-h-11 w-full rounded-xl border border-white/25 px-4 py-2.5 text-sm font-bold text-white disabled:opacity-60"
                        >
                          Complete Job
                        </button>
                      </div>
                    </div>
                  ) : item.action === "complete_journey" ? (
                    <div
                      className="rounded-xl border border-white/15 bg-navy/80 p-3"
                      data-owner-journey-confirm={item.action}
                      data-owner-tip-prompt
                      role="group"
                      aria-label={confirmCopy.title}
                    >
                      <p className="text-sm font-semibold text-white">{confirmCopy.title}</p>
                      <div className="mt-3 flex flex-col gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          data-owner-tip-yes
                          onClick={() => {
                            setJourneyConfirm(null);
                            void handleJourneyAction(booking, "complete_journey", {
                              customerTipped: true,
                            });
                          }}
                          className="min-h-12 w-full rounded-xl bg-emerald px-4 py-3 text-sm font-bold text-navy disabled:opacity-60"
                        >
                          {busy ? "Updating…" : "Yes"}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          data-owner-tip-no
                          onClick={() => {
                            setJourneyConfirm(null);
                            void handleJourneyAction(booking, "complete_journey", {
                              customerTipped: false,
                            });
                          }}
                          className="min-h-12 w-full rounded-xl bg-white px-4 py-3 text-sm font-bold text-navy disabled:opacity-60"
                        >
                          {busy ? "Updating…" : "No"}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          data-owner-tip-cancel
                          data-owner-journey-confirm-cancel={item.action}
                          onClick={() => setJourneyConfirm(null)}
                          className="min-h-11 w-full rounded-xl border border-white/20 px-4 py-2.5 text-sm font-semibold text-white/85 disabled:opacity-60"
                        >
                          {confirmCopy.cancelLabel}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div
                      className="rounded-xl border border-white/15 bg-navy/80 p-3"
                      data-owner-journey-confirm={item.action}
                      role="group"
                      aria-label={confirmCopy.title}
                    >
                      <p className="text-sm font-semibold text-white">{confirmCopy.title}</p>
                      {confirmCopy.body ? (
                        <p className="mt-1 text-xs leading-relaxed text-white/65">
                          {confirmCopy.body}
                        </p>
                      ) : null}
                      <div className="mt-3 flex flex-col gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          data-owner-journey-confirm-yes={item.action}
                          onClick={() => {
                            setJourneyConfirm(null);
                            void handleJourneyAction(booking, item.action);
                          }}
                          className="min-h-12 w-full rounded-xl bg-white px-4 py-3 text-sm font-bold text-navy disabled:opacity-60"
                        >
                          {busy ? "Updating…" : confirmCopy.confirmLabel}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          data-owner-journey-confirm-cancel={item.action}
                          onClick={() => setJourneyConfirm(null)}
                          className="min-h-11 w-full rounded-xl border border-white/20 px-4 py-2.5 text-sm font-semibold text-white/85 disabled:opacity-60"
                        >
                          {confirmCopy.cancelLabel}
                        </button>
                      </div>
                    </div>
                  )
                ) : null}
              </div>
            );
          })}
        </div>
        {booking.arrivalNotificationStatus === "failed" ? (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void handleJourneyAction(booking, "arrived_pickup", {
                retryArrivalNotification: true,
              })
            }
            className="min-h-11 w-full rounded-xl border border-amber-400/40 bg-amber-500/15 px-4 py-2.5 text-sm font-semibold text-amber-100 disabled:opacity-60"
          >
            {busy ? "Retrying…" : "Retry arrival notification"}
          </button>
        ) : null}
      </div>
    );
  }

  function renderBookingCard(
    booking: OwnerPaidBookingSummary,
    options?: { compact?: boolean; displayLeg?: OwnerJourneyLeg },
  ) {
    const displayLeg: OwnerJourneyLeg =
      options?.displayLeg ??
      (booking.returnJourney &&
      booking.outboundJourneyStatus === "completed" &&
      booking.returnJourneyStatus !== "completed"
        ? "return"
        : "outbound");
    const outboundDone =
      booking.outboundJourneyStatus === "completed" ||
      (!booking.returnJourney &&
        (booking.journeyStatus === "completed" || booking.allLegsCompleted === true));
    const returnDone = booking.returnJourneyStatus === "completed";
    const thisLegCompleted = displayLeg === "return" ? returnDone : outboundDone;
    const thisLegActive =
      !thisLegCompleted && (displayLeg === "outbound" ? !outboundDone : outboundDone && !returnDone);
    const thisLegCancelled =
      (booking.cancelledLegs ?? []).includes(displayLeg) ||
      (displayLeg === "outbound"
        ? Boolean(booking.outboundCancelledAt?.trim())
        : Boolean(booking.returnCancelledAt?.trim()));
    /** Closed as an unsuccessful pickup: its own outcome, never "Cancelled" or "Completed". */
    const unsuccessfulPickup = (booking.unsuccessfulPickups ?? []).find((m) => m.leg === displayLeg);
    const anyUnsuccessfulPickup = Boolean(booking.unsuccessfulPickups?.length);
    const isClosed = isOperationallyCancelled(booking.status) || thisLegCancelled || Boolean(unsuccessfulPickup);
    const isCompleted = thisLegCompleted;
    const isActiveCard = !options?.compact && !isClosed && thisLegActive;
    const paymentStatusKey = String(booking.status || "");
    const awaitingPayment =
      paymentStatusKey === "awaiting_payment" || paymentStatusKey === "unpaid";
    const cancelledOrRefunded =
      isClosed ||
      paymentStatusKey === "refunded" ||
      paymentStatusKey === "refunded_active" ||
      booking.paymentStatus === "fully_refunded";
    const returnOfferUi = ownerManualReturnOfferUi({
      displayedLegCompleted: thisLegCompleted,
      cancelledOrRefunded,
      customerEmail: booking.customerEmail,
      offerStatus: booking.returnOffer?.status,
      offerSentAt: booking.returnOffer?.sentAt,
      returnAlreadyIncluded: Boolean(booking.returnJourney),
      correspondingReturnBooked:
        booking.returnOffer?.reason === "Customer booked the return separately",
    });
    const canEdit = !isClosed && !isCompleted;
    const canAdminConfirm = !isClosed && !isCompleted;
    const showOfferUpdated =
      offerUpdatedConfirmationRef === booking.paymentReference && canAdminConfirm;
    const refundOpen = refundConfirmRef === booking.paymentReference;
    const paidNum = parseFloat(String(booking.amountPaid).replace(/[^\d.]/g, "") || "0");
    const refundedNum =
      typeof booking.amountRefunded === "number"
        ? booking.amountRefunded
        : booking.status === "refunded" || booking.status === "refunded_active"
          ? paidNum
          : 0;
    const remainingNum = remainingRefundableBalance(paidNum, refundedNum);
    // After an unsuccessful pickup, refunds are decided and sent from the incident.
    const canRefundOrCancel =
      !unsuccessfulPickup &&
      booking.operationalStatus !== "unsuccessful_pickup" &&
      (!isOperationallyCancelled(booking) || remainingNum > 0.001);
    const showMarkExternalRefund = !anyUnsuccessfulPickup && canMarkExternalRefund({
      status: booking.status,
      operationalStatus: booking.operationalStatus,
      paymentStatus: booking.paymentStatus,
      amountPaid: paidNum,
      amountRefunded: refundedNum,
    });
    const externalConfirmOpen = externalRefundConfirmRef === booking.paymentReference;
    const showEvidence =
      isCompleted ||
      isClosed ||
      Boolean(booking.trackingToken) ||
      (diagnostics[booking.paymentReference]?.gpsPointCount ?? 0) > 0;
    const nextDate =
      displayLeg === "return"
        ? (booking.returnDate || "").trim()
        : (booking.tripDate || "").trim();
    const nextTime =
      displayLeg === "return"
        ? booking.returnTime || "—"
        : booking.tripTime || "—";
    const isReturnNext = displayLeg === "return";
    const routeLabel = isReturnNext
      ? `${booking.dropoffLabel} → ${booking.pickupLabel}`
      : `${booking.pickupLabel} → ${booking.dropoffLabel}`;
    const legFare =
      displayLeg === "return"
        ? booking.returnFare
        : booking.returnJourney
          ? booking.outboundFare
          : booking.amount;
    const fareLabel =
      typeof legFare === "number" && Number.isFinite(legFare)
        ? `£${legFare.toFixed(2)}`
        : typeof booking.amount === "number"
          ? `£${booking.amount.toFixed(2)}`
          : booking.amountPaid || "—";
    const flightLabel = isReturnNext
      ? booking.returnFlightNumber?.trim()
      : booking.flightNumber?.trim();
    const vehicleLabel = booking.vehicle
      ? booking.vehicle.toLowerCase().includes("minibus")
        ? "MINIBUS"
        : booking.vehicle.toLowerCase().includes("estate")
          ? "ESTATE"
          : booking.vehicle.toLowerCase().includes("saloon") ||
              booking.vehicle.toLowerCase().includes("standard")
            ? "SALOON"
            : booking.vehicle
      : null;
    const airportAccessLabel = formatAirportAccessOptionDashboardValue({
      expressDropOffSelected: booking.expressDropOffSelected,
      expressDropOffFee: booking.expressDropOffFee,
      expressDropOffAirport: booking.expressDropOffAirport ?? booking.airportCode,
      airportCode: booking.airportCode,
      fromAirport: booking.isFromAirport,
      returnJourney: booking.returnJourney,
      terminalAccessVisits: booking.terminalAccessVisits,
      outboundAirportAccessOption: booking.outboundAirportAccessOption,
      returnAirportAccessOption: booking.returnAirportAccessOption,
      airportAccessOption: booking.airportAccessOption,
      outboundAirportAccessChargeGbp: booking.outboundAirportAccessChargeGbp,
      returnAirportAccessChargeGbp: booking.returnAirportAccessChargeGbp,
    });
    const displayedNav = resolveOwnerDisplayedLegNav({
      displayedLeg: displayLeg,
      pickupLabel: booking.pickupLabel,
      dropoffLabel: booking.dropoffLabel,
      airportCode: booking.airportCode,
      isFromAirport: booking.isFromAirport,
      quoteSnapshot: booking.quoteSnapshot,
    });
    const customerBookingDetails = {
      customerName: booking.customerName,
      customerReference: booking.customerReference,
      tripDate: nextDate,
      tripTime: nextTime === "—" ? "" : nextTime,
      pickupLabel: isReturnNext ? booking.dropoffLabel : booking.pickupLabel,
      dropoffLabel: isReturnNext ? booking.pickupLabel : booking.dropoffLabel,
      returnLeg: isReturnNext,
      passengers: booking.passengers,
      suitcases: booking.suitcases,
      flightNumber: flightLabel,
      cashDueGbp: remainingCashDueGbp(booking),
    };
    const customerMessage = ownerCustomerBookingMessage(customerBookingDetails);
    const customerContact = ownerCustomerContactActions(booking.mobileNumber, customerMessage);
    const customerEmailHref = ownerCustomerEmailHref(booking.customerEmail, customerBookingDetails);
    const customerRef = booking.customerReference?.trim().toUpperCase();

    const moreOptions = (
      <details
        className="rounded-xl border border-white/10 bg-navy/40"
        data-owner-more-options
      >
        <summary className="cursor-pointer list-none px-3 py-2.5 text-sm font-semibold text-white/70 marker:content-none [&::-webkit-details-marker]:hidden">
          More options ▼
        </summary>
        <div className="space-y-3 border-t border-white/10 px-3 py-3">
          <div data-owner-google-ads-status>
            <button type="button" disabled={Boolean(adsValidationBusy)} onClick={() => void handleAdsValidation(booking)}
              className="mb-2 rounded-lg border border-white/20 px-3 py-2 text-sm text-white disabled:opacity-50">
              {adsValidationBusy === booking.paymentReference ? "Validating…" : "Validate Google Ads (no import)"}
            </button>
            {adsValidation[booking.paymentReference] ? <p className="mb-2 break-words text-sm text-amber-100" role="status">
              Validation only — no conversion imported: {adsValidation[booking.paymentReference]}
            </p> : null}

            <p className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-white/40">
              Google Ads
            </p>
            <p className="text-sm text-white/70">
              Came from a Google ad:{" "}
              <span className="font-semibold text-white" data-came-from-google-ad>
                {booking.cameFromGoogleAd ? "Yes" : "No / not known"}
              </span>
            </p>
            <p className="text-sm text-white/70" data-owner-heard-about>
              How they heard about us:{" "}
              <span className="font-semibold text-white">{booking.heardAbout || "Not answered"}</span>
            </p>
            <p className="text-sm text-white/70">
              Paid booking conversion:{" "}
              <span className="font-semibold text-white">
                {ownerGoogleAdsPaidConversionLabel(
                  booking.googleAdsPaidConversionStatus,
                  booking.googleAdsClickIdCaptured === true,
                  booking.googleAdsPaidConversionClickIdType,
                  booking.googleAdsPaidConversionLastError,
                )}
              </span>
            </p>
            {booking.googleAdsPaidConversionClickIdType ? (
              <p className="mt-1 text-xs text-white/55">
                Click ID captured: {booking.googleAdsPaidConversionClickIdType}
              </p>
            ) : null}
            {booking.googleAdsPaidConversionStatus === "failed" &&
            !isApiNotApprovedError(booking.googleAdsPaidConversionLastError) &&
            booking.googleAdsPaidConversionLastError ? (
              <p className="mt-1 break-words text-xs text-red-200/80">
                {booking.googleAdsPaidConversionLastError}
              </p>
            ) : null}
          </div>
          {(booking.customerEmail || booking.mobileNumber || booking.arrivedPickupAt) && (
            <div>
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-white/40">
                Customer contact
              </p>
              <div className="flex flex-col gap-2">
                {customerEmailHref ? (
                  <a
                    href={customerEmailHref}
                    className="inline-flex min-h-11 w-full items-center justify-center rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white"
                  >
                    Email customer
                  </a>
                ) : null}
                {customerContact ? (
                  <a
                    href={customerContact.whatsAppHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-11 w-full items-center justify-center rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white"
                  >
                    WhatsApp
                  </a>
                ) : null}
              </div>
              <div className="mt-2 space-y-1 text-sm text-white/70">
                {booking.arrivedPickupAt ? (
                  <p>
                    Driver has arrived:{" "}
                    <span className="font-semibold text-white">
                      {formatArrivedPickupHhMm(booking.arrivedPickupAt)}
                    </span>
                  </p>
                ) : null}
                <p>
                  Customer notification:{" "}
                  <span className="font-semibold text-white">
                    {arrivalNotificationLabel(booking)}
                  </span>
                </p>
                {booking.arrivalNotificationStatus === "failed" &&
                booking.arrivalNotificationError ? (
                  <p className="text-xs text-red-200/80">{booking.arrivalNotificationError}</p>
                ) : null}
              </div>
            </div>
          )}

          <div className="flex flex-col gap-2">
            {booking.journeyStatus === "arrived_pickup" && !isCompleted && !isClosed ? (
              <button
                type="button"
                disabled={busyRef === booking.paymentReference}
                onClick={() => {
                  void (async () => {
                    setBusyRef(booking.paymentReference);
                    setError("");
                    try {
                      const outcome = openArrivalWhatsAppForBooking(booking);
                      setMessage(
                        outcome === "opened"
                          ? "WhatsApp arrival message opened — press Send to message the customer."
                          : "No customer mobile on this booking for WhatsApp.",
                      );
                    } catch (err) {
                      setError(err instanceof Error ? err.message : "Could not open WhatsApp");
                    } finally {
                      setBusyRef("");
                    }
                  })();
                }}
                className="min-h-11 w-full rounded-xl border border-emerald/40 bg-emerald/15 px-4 py-2.5 text-sm font-bold text-emerald disabled:opacity-60"
              >
                Open WhatsApp arrival message
              </button>
            ) : null}
            {canEdit ? (
              <button
                type="button"
                disabled={busyRef === booking.paymentReference}
                onClick={() => setEditingBooking(booking)}
                className="min-h-11 w-full rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-60"
              >
                Edit Booking
              </button>
            ) : null}
            {returnOfferUi.showAction ? (
              <div data-owner-manual-return-offer>
                <button
                  type="button"
                  disabled={busyRef === booking.paymentReference || !returnOfferUi.enabled}
                  onClick={() => void handleSendReturnOfferNow(booking)}
                  className="min-h-11 w-full rounded-xl border border-emerald/50 bg-emerald/20 px-4 py-2.5 text-sm font-bold text-emerald disabled:opacity-60"
                >
                  {busyRef === booking.paymentReference ? "Sending…" : returnOfferUi.label}
                </button>
                {returnOfferUi.explanation ? (
                  <p className="mt-1 text-xs text-amber-100/90">{returnOfferUi.explanation}</p>
                ) : null}
              </div>
            ) : null}
            {canAdminConfirm ? (
              <button
                type="button"
                disabled={busyRef === booking.paymentReference}
                onClick={() => void handleSendUpdatedConfirmation(booking)}
                className="min-h-11 w-full rounded-xl border border-sky-400/40 bg-sky-500/15 px-4 py-2.5 text-sm font-semibold text-sky-100 disabled:opacity-60"
              >
                {busyRef === booking.paymentReference
                  ? "Sending…"
                  : "Resend Updated Confirmation"}
              </button>
            ) : null}
            {!isClosed && !isCompleted && booking.customerEmail && !isExecutiveVehicle(booking.vehicle) &&
              ["BFS", "BHD", "DUB"].includes(matchServedAirportCode(displayLeg === "return" ? booking.dropoffLabel : booking.pickupLabel) ?? "") &&
              (displayLeg === "return" ? booking.returnAirportAccessOption : booking.outboundAirportAccessOption ?? booking.airportAccessOption) !== "meet-greet" ? (
              <button type="button" disabled={busyRef === booking.paymentReference} onClick={() => void handleSendMeetGreet(booking, displayLeg)}
                className="min-h-11 w-full rounded-xl border border-emerald/40 bg-emerald/10 px-4 py-2.5 text-sm font-semibold text-emerald disabled:opacity-60">
                {busyRef === booking.paymentReference ? "Sending…" : "Send Meet & Greet Email"}
              </button>
            ) : null}
            <button
              type="button"
              disabled={busyRef === booking.paymentReference}
              onClick={() => void handleResend(booking)}
              className="min-h-11 w-full rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-60"
            >
              {busyRef === booking.paymentReference ? "Sending…" : "Resend Confirmation"}
            </button>
            {onQuoteAgain ? (
              <button
                type="button"
                onClick={() => onQuoteAgain(booking)}
                className="min-h-11 w-full rounded-xl border border-emerald/40 px-4 py-2.5 text-sm font-semibold text-emerald"
              >
                Quote this customer again
              </button>
            ) : null}
            {isCompleted || booking.reviewRequest
              ? googleReviewRequestChannels({
                  hasUsableEmail: isUsableMailbox(booking.customerEmail),
                  hasUsableMobile: Boolean(toWhatsAppDigits(bookingCustomerMobile(booking))),
                }).map((channel) =>
                  channel === "email" ? (
                    booking.reviewRequest?.status === "handed_over" ? (
                      <p key="email-review" className="rounded-xl border border-white/15 px-4 py-2.5 text-sm text-white/80">
                        Review email is with the Email Centre. Check its delivery status in the Email Centre (More → Email Centre) before sending another.
                      </p>
                    ) : booking.reviewRequest?.status === "sent" ? (
                      <button
                        key="email-review"
                        type="button"
                        disabled={busyRef === booking.paymentReference}
                        onClick={() => {
                          if (
                            window.confirm(
                              "A review request was already sent. Send another copy to the customer?",
                            )
                          ) {
                            void handleReviewRequest(booking, true);
                          }
                        }}
                        className="min-h-11 w-full rounded-xl border border-amber-300/40 px-4 py-2.5 text-sm font-semibold text-amber-100 disabled:opacity-60"
                      >
                        Resend Email Review Request
                      </button>
                    ) : (
                      <button
                        key="email-review"
                        type="button"
                        disabled={busyRef === booking.paymentReference}
                        onClick={() => void handleReviewRequest(booking, false)}
                        className="min-h-11 w-full rounded-xl border border-emerald/40 bg-emerald/15 px-4 py-2.5 text-sm font-semibold text-emerald disabled:opacity-60"
                      >
                        {booking.reviewRequest?.status === "failed"
                          ? "Retry Email Review Request"
                          : "Email Review Request"}
                      </button>
                    )
                  ) : channel === "whatsapp" ? (
                    <button
                      key="whatsapp-review"
                      type="button"
                      onClick={() => {
                        const outcome = openReviewWhatsAppForBooking(booking);
                        setMessage(
                          outcome === "opened"
                            ? "WhatsApp review request opened — press Send to message the customer."
                            : "No usable customer mobile on this booking for WhatsApp.",
                        );
                      }}
                      className="min-h-11 w-full rounded-xl border border-emerald/40 bg-emerald/15 px-4 py-2.5 text-sm font-semibold text-emerald"
                    >
                      WhatsApp Review Request
                    </button>
                  ) : null,
                )
              : null}
            {isCompleted && !isClosed ? (
              <div className="border-t border-amber-400/25 pt-3" data-owner-reopen-section>
                <button
                  type="button"
                  data-owner-reopen-job
                  disabled={busyRef === booking.paymentReference}
                  onClick={() => {
                    const milestones = displayedLegMilestones(booking, displayLeg);
                    setReopenConfirm({
                      paymentReference: booking.paymentReference,
                      trackingToken: milestones.token,
                      displayLeg,
                    });
                  }}
                  className="min-h-11 w-full rounded-xl border border-amber-400/40 bg-transparent px-4 py-2.5 text-left text-sm font-semibold text-amber-100 disabled:opacity-60"
                >
                  ↩ Reopen job
                </button>
              </div>
            ) : null}
            {showEvidence ? (
              <a
                href={`/owner/journey-evidence/?ref=${encodeURIComponent(booking.paymentReference)}`}
                className="inline-flex min-h-11 w-full items-center justify-center rounded-xl border border-sky-400/40 bg-sky-500/15 px-4 py-2.5 text-sm font-bold text-sky-100"
              >
                View Journey Evidence
              </a>
            ) : null}
            <button
              type="button"
              disabled={
                diagnosticBusyRef === booking.paymentReference ||
                busyRef === booking.paymentReference
              }
              onClick={() => void handleTrackingDiagnostic(booking)}
              className="min-h-11 w-full rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white/80 disabled:opacity-60"
            >
              {diagnosticBusyRef === booking.paymentReference
                ? "Loading diagnostic…"
                : "Tracking diagnostic (read-only)"}
            </button>
            <button
              type="button"
              disabled={
                refundDiagBusyRef === booking.paymentReference ||
                busyRef === booking.paymentReference
              }
              onClick={() => void handleRefundDiagnostic(booking)}
              className="min-h-11 w-full rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white/80 disabled:opacity-60"
            >
              {refundDiagBusyRef === booking.paymentReference
                ? "Loading refund diagnostics…"
                : "Refund diagnostics (read-only)"}
            </button>
            {canRefundOrCancel ? (
              <button
                type="button"
                disabled={busyRef === booking.paymentReference}
                onClick={() => {
                  setExternalRefundConfirmRef(null);
                  setRefundConfirmRef(refundOpen ? null : booking.paymentReference);
                }}
                className="min-h-11 w-full rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-2.5 text-sm font-semibold text-red-200 disabled:opacity-60"
              >
                {isClosed ? "Issue refund on cancelled booking" : "Cancel / Refund"}
              </button>
            ) : null}
            {unsuccessfulPickup ? (
              <p className="rounded-xl border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-100" data-owner-unsuccessful-pickup>
                Unsuccessful pickup {unsuccessfulPickup.reference}. Refunds and the evidence report are in the mobile dashboard, under More, Unsuccessful pickups.
              </p>
            ) : null}
            {showMarkExternalRefund && !externalConfirmOpen ? (
              <button
                type="button"
                disabled={busyRef === booking.paymentReference}
                onClick={() => {
                  setRefundConfirmRef(null);
                  setExternalRefundConfirmRef(booking.paymentReference);
                }}
                className="min-h-11 w-full rounded-xl border border-amber-400/40 bg-amber-500/10 px-4 py-2.5 text-sm font-semibold text-amber-100 disabled:opacity-60"
              >
                Mark as refunded
              </button>
            ) : null}
          </div>

          {showOfferUpdated ? (
            <div className="rounded-xl border border-sky-400/30 bg-sky-500/10 p-3">
              <p className="text-sm text-sky-100">
                Booking saved. Send an updated confirmation to the customer?
              </p>
              {fareAdjustMessage ? (
                <p className="mt-2 text-sm text-amber-100">{fareAdjustMessage}</p>
              ) : null}
              <button
                type="button"
                disabled={busyRef === booking.paymentReference}
                onClick={() => void handleSendUpdatedConfirmation(booking)}
                className="mt-3 min-h-11 w-full rounded-xl bg-sky-500 px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60"
              >
                Resend Updated Confirmation
              </button>
            </div>
          ) : null}

          {refundOpen ? (
            <OwnerCancelRefundModal
              ownerKey={ownerKey}
              booking={booking}
              busy={busyRef === booking.paymentReference}
              onBusyChange={(next) => setBusyRef(next ? booking.paymentReference : "")}
              onClose={() => setRefundConfirmRef(null)}
              onSuccess={(result) => void handleCancelRefundSuccess(result, booking)}
              onError={(message) => setError(message)}
              openedFromLeg={displayLeg}
            />
          ) : null}

          {externalConfirmOpen ? (
            <div className="rounded-xl border border-amber-400/35 bg-amber-500/10 p-3">
              <p className="text-sm font-semibold text-amber-50">
                Has this customer already been refunded manually in SumUp?
              </p>
              <p className="mt-2 text-xs leading-relaxed text-amber-50/80">
                Only use this if you have already refunded the customer outside this website. This
                will NOT send money. It does not call SumUp, closes the booking as Cancelled /
                Refunded, removes it from active jobs, and keeps the original payment for audit. No
                refund email is sent.
              </p>
              <div className="mt-3 flex flex-col gap-2">
                <button
                  type="button"
                  disabled={busyRef === booking.paymentReference}
                  onClick={() => void handleMarkExternalRefund(booking)}
                  className="min-h-11 w-full rounded-xl bg-amber-300 px-4 py-2.5 text-sm font-bold text-navy disabled:opacity-60"
                >
                  {busyRef === booking.paymentReference
                    ? "Closing…"
                    : "Yes — close as refunded"}
                </button>
                <button
                  type="button"
                  disabled={busyRef === booking.paymentReference}
                  onClick={() => setExternalRefundConfirmRef(null)}
                  className="min-h-11 w-full rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-60"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}

          <dl className="grid gap-2 text-xs text-white/55">
            <div>
              <dt className="text-white/35">Ref</dt>
              <dd className="break-all text-white/70">{booking.paymentReference}</dd>
            </div>
            <div>
              <dt className="text-white/35">Assigned driver</dt>
              <dd>
                {assignedDriverDisplay(booking.assignedDriverLabel, booking.assignedDriverName)}
              </dd>
            </div>
            <div>
              <dt className="text-white/35">Mobile</dt>
              <dd>{booking.mobileNumber || "—"}</dd>
            </div>
            <div>
              <dt className="text-white/35">Email</dt>
              <dd className="break-all">{booking.customerEmail || "—"}</dd>
            </div>
            {booking.returnJourney ? (
              <div>
                <dt className="text-white/35">Return</dt>
                <dd>
                  {booking.returnDate || "—"} · {booking.returnTime || "—"}
                </dd>
              </div>
            ) : null}
            {!options?.compact ? (
              <div>
                <dt className="text-white/35">Review request</dt>
                <dd>
                  {reviewStatusLabel(
                    booking.reviewRequest?.status,
                    booking.reviewRequest?.dueAt,
                    booking.reviewRequest?.lastError,
                  )}
                  {booking.reviewRequest?.status === "sent" &&
                  reviewOwnerCopyLabel(booking.reviewRequest.ownerBccSent) ? (
                    <span className="mt-1 block text-white/70">
                      {reviewOwnerCopyLabel(booking.reviewRequest.ownerBccSent)}
                    </span>
                  ) : null}
                </dd>
              </div>
            ) : null}
            {booking.returnOffer || returnOfferUi.showAction ? (
              <div className="col-span-2">
                <dt className="text-white/35">Return Offer</dt>
                <dd className="space-y-1.5 text-white/70">
                  {booking.returnOffer ? (
                    <>
                      <p>
                        Eligible: {booking.returnOffer.eligible ? "Yes" : "No"}
                        {booking.returnOffer.reason ? ` · ${booking.returnOffer.reason}` : ""}
                      </p>
                      {booking.returnOffer.type ? <p>Type: {booking.returnOffer.type}</p> : null}
                      {booking.returnOffer.status ? <p>Status: {booking.returnOffer.status}</p> : null}
                      {booking.returnOffer.scheduledAt ? (
                        <p>Scheduled: {formatUkInstant(booking.returnOffer.scheduledAt)}</p>
                      ) : null}
                      {booking.returnOffer.sentAt ? (
                        <p>Sent: {formatUkInstant(booking.returnOffer.sentAt)}</p>
                      ) : null}
                      <p>
                        Redeemed: {booking.returnOffer.redeemed ? "Yes" : "No"}
                        {booking.returnOffer.returnBookingPaymentReference
                          ? ` · ${booking.returnOffer.returnBookingPaymentReference}`
                          : " · Return booking: —"}
                      </p>
                    </>
                  ) : (
                    <p>Manual 5% return offer available after this completed journey.</p>
                  )}
                  {returnOfferUi.showAction ? (
                    <div data-owner-manual-return-offer>
                      <button
                        type="button"
                        disabled={busyRef === booking.paymentReference || !returnOfferUi.enabled}
                        onClick={() => void handleSendReturnOfferNow(booking)}
                        className="mt-1 min-h-11 w-full rounded-xl border border-emerald/50 bg-emerald/20 px-4 py-2.5 text-sm font-bold text-emerald disabled:opacity-60"
                      >
                        {busyRef === booking.paymentReference ? "Sending…" : returnOfferUi.label}
                      </button>
                      {returnOfferUi.explanation ? (
                        <p className="mt-1 text-xs text-amber-100/90">{returnOfferUi.explanation}</p>
                      ) : null}
                    </div>
                  ) : booking.returnOffer?.sendBlockedReason ? (
                    <p className="text-xs text-amber-100/90">
                      Automatic offer: {booking.returnOffer.sendBlockedReason}
                    </p>
                  ) : null}
                </dd>
              </div>
            ) : null}
          </dl>
        </div>
      </details>
    );

    return (
      <li
        key={`${booking.paymentReference}-${displayLeg}`}
        className={`overflow-x-hidden rounded-2xl border p-3 sm:p-4 ${
          options?.compact || isClosed || isCompleted
            ? "border-white/10 bg-navy/40"
            : "border-white/15 bg-navy/60"
        }`}
        data-owner-job-card={isActiveCard ? "active" : "history"}
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <p
              className="break-words text-xl font-bold tabular-nums text-white sm:text-2xl"
              data-owner-job-when
            >
              {isReturnNext ? "Return · " : ""}
              {formatDisplayTripDate(nextDate)} · {nextTime}
            </p>
            <p className="mt-1 flex flex-wrap items-baseline gap-x-2 break-words text-base font-semibold text-white">
              <span>{booking.customerName}</span>
              {customerRef ? (
                <span className="font-mono text-sm font-bold tracking-wide text-emerald" data-owner-job-ref>
                  {customerRef}
                </span>
              ) : null}
            </p>
            {fareLabel !== "—" ? (
              <p className="mt-1 text-sm text-white/65">{fareLabel}</p>
            ) : null}
            <p className="mt-1 break-words text-sm text-white/80">{routeLabel}</p>
            {booking.returnJourney ? (
              <p className="mt-1 text-[11px] font-semibold uppercase tracking-wider text-white/45">
                {displayLeg === "return" ? "Return leg" : "Outbound leg"}
              </p>
            ) : null}
            {awaitingPayment ? (
              <p className="mt-1 text-xs font-semibold text-amber-100">
                Payment status: awaiting payment
              </p>
            ) : null}
            {(refundedNum > 0 ||
              booking.status === "partially_refunded" ||
              booking.status === "refunded_active") && (
              <p className="mt-1 rounded-lg px-2 py-1 text-xs font-semibold" style={REFUND_NOTE_COLOURS.amber}>
                Paid {booking.amountPaid}
                {` · refunded £${Math.max(0, refundedNum - (booking.refundProgress?.pendingGbp ?? 0)).toFixed(2)}`}
                {booking.refundProgress?.pendingGbp ? ` · pending £${booking.refundProgress.pendingGbp.toFixed(2)}` : ""}
                {` · remaining £${remainingNum.toFixed(2)}`}
              </p>
            )}
            {booking.paymentMethod === "DEPOSIT_CARD_BALANCE" ? (
              <div data-owner-card-balance className="mt-2 rounded-xl border border-emerald/30 bg-emerald/10 px-3 py-2">
                <p className="text-xs font-semibold uppercase tracking-wider text-emerald">
                  Deposit + card balance
                </p>
                <p className="mt-1 text-sm text-white/85">
                  Total fare {formatGbpAmount(booking.totalFare ?? booking.amount ?? 0)} · paid{" "}
                  {booking.amountPaid}
                </p>
                {booking.cardBalanceStatusLine ? (
                  <p className="mt-0.5 text-xs text-white/75">{booking.cardBalanceStatusLine}</p>
                ) : null}
              </div>
            ) : null}
            {booking.paymentMethod === "DEPOSIT_CASH" ? (
              <div className="mt-2 rounded-xl border border-amber-400/30 bg-amber-500/10 px-3 py-2">
                <p className="text-xs font-semibold uppercase tracking-wider text-amber-100">
                  {booking.cashCollected ? "Cash collected" : "CASH DUE"}
                </p>
                <p className="mt-1 text-sm text-white/85">
                  Total fare {formatGbpAmount(booking.totalFare ?? booking.amount ?? 0)} · deposit{" "}
                  {booking.amountPaid}
                  {remainingCashDueGbp(booking) > 0
                    ? ` · cash due ${formatGbpAmount(remainingCashDueGbp(booking))}`
                    : booking.cashCollected
                      ? " · cash collected"
                      : ""}
                </p>
                <button
                  type="button"
                  disabled={busyRef === booking.paymentReference}
                  onClick={() =>
                    void handleMarkCashCollected(booking, booking.cashCollected !== true)
                  }
                  className="mt-2 min-h-10 rounded-lg bg-emerald px-3 py-1.5 text-xs font-bold text-navy disabled:opacity-60"
                >
                  {booking.cashCollected ? "Undo cash collected" : "Mark cash collected"}
                </button>
              </div>
            ) : null}
          </div>
          <span
            className={`shrink-0 rounded-full border px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider ${
              unsuccessfulPickup
                ? "border-amber-400/30 bg-amber-500/10 text-amber-100"
                : isClosed
                ? "border-red-400/30 bg-red-500/10 text-red-100"
                : awaitingPayment
                  ? "border-amber-400/30 bg-amber-500/10 text-amber-100"
                  : isCompleted
                    ? "border-white/20 bg-white/5 text-white/70"
                    : booking.status === "partially_refunded"
                      ? "border-amber-400/30 bg-amber-500/10 text-amber-100"
                      : "border-emerald/40 bg-emerald/15 text-emerald"
            }`}
          >
            {unsuccessfulPickup
              ? "Unsuccessful pickup"
              : isClosed
              ? booking.status === "cancelled"
                ? "Cancelled"
                : refundProgressLabel(booking.refundProgress) || "Refunded"
              : awaitingPayment
                ? "Awaiting payment"
                : isCompleted
                  ? "Completed"
                  : booking.status === "refunded_active"
                    ? refundProgressLabel(booking.refundProgress) || "Fully refunded · Active"
                    : journeyStatusLabel(
                        displayLeg === "return"
                          ? booking.returnJourneyStatus || booking.journeyStatus
                          : booking.outboundJourneyStatus || booking.journeyStatus,
                      )}
          </span>
        </div>
        <RefundProgressNote
          paymentReference={booking.paymentReference}
          progress={booking.refundProgress}
          ownerKey={ownerKey}
          onUpdate={(r) =>
            setBookings((current) =>
              current.map((entry) =>
                entry.paymentReference === booking.paymentReference
                  ? {
                      ...entry,
                      refundProgress: r.progress ?? entry.refundProgress,
                      amountRefunded: r.amountRefunded ?? entry.amountRefunded,
                      status: (r.status as OwnerPaidBookingSummary["status"]) || entry.status,
                      paymentStatus: (r.paymentStatus as OwnerPaidBookingSummary["paymentStatus"]) || entry.paymentStatus,
                    }
                  : entry,
              ),
            )
          }
        />

        <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-sm text-white/70">
          <div>
            <dt className="text-[11px] text-white/40">Pickup</dt>
            <dd>
              <OwnerWazeAddressLink kind="pickup" point={displayedNav.pickup} />
            </dd>
          </div>
          <div>
            <dt className="text-[11px] text-white/40">Destination</dt>
            <dd>
              <OwnerWazeAddressLink kind="destination" point={displayedNav.destination} />
            </dd>
          </div>
          {customerContact ? (
            <div className="col-span-2">
              <dt className="text-[11px] text-white/40">Customer</dt>
              <dd>
                <OwnerCustomerCallWhatsApp phone={booking.mobileNumber} message={customerMessage} />
              </dd>
            </div>
          ) : null}
          <div>
            <dt className="text-[11px] text-white/40">Fare</dt>
            <dd>{fareLabel}</dd>
          </div>
          <div>
            <dt className="text-[11px] text-white/40">Status</dt>
            <dd>{journeyStatusLabel(booking.journeyStatus)}</dd>
          </div>
          {vehicleLabel ? (
            <div>
              <dt className="text-[11px] text-white/40">Service</dt>
              <dd className="font-semibold text-white">{vehicleLabel}</dd>
            </div>
          ) : null}
          {flightLabel ? (
            <div>
              <dt className="text-[11px] text-white/40">Flight</dt>
              <dd className="font-semibold text-white">{flightLabel}</dd>
            </div>
          ) : null}
          {airportAccessLabel ? (
            <div className="col-span-2">
              <dt className="text-[11px] text-white/40">Airport access</dt>
              <dd className="font-semibold text-white">{airportAccessLabel}</dd>
            </div>
          ) : null}
          {isDublinAirportCode(booking.airportCode) ? (
            <div className="col-span-2">
              <dt className="text-[11px] text-white/40">Dublin arrival terminal</dt>
              <dd className="font-semibold text-white">
                {dublinArrivalTerminalLabel(activeLegDublinArrivalTerminal(booking))}
              </dd>
            </div>
          ) : null}
          {typeof booking.passengers === "number" || typeof booking.suitcases === "number" ? (
            <div className="col-span-2">
              <dt className="text-[11px] text-white/40">Passengers / luggage</dt>
              <dd>
                {typeof booking.passengers === "number" ? `${booking.passengers} pax` : "—"}
                {" · "}
                {typeof booking.suitcases === "number"
                  ? `${booking.suitcases} suitcases`
                  : "—"}
                {typeof booking.childSeats === "number" && booking.childSeats > 0
                  ? ` · ${booking.childSeats} child seat${booking.childSeats === 1 ? "" : "s"}${
                      booking.childSeatNotes ? ` (${booking.childSeatNotes})` : ""
                    }`
                  : ""}
              </dd>
            </div>
          ) : null}
          {typeof booking.refundDueAmount === "number" && booking.refundDueAmount > 0 ? (
            <div className="col-span-2">
              <dt className="text-[11px] text-amber-200/80">Refund due</dt>
              <dd className="font-semibold text-amber-100">
                £{booking.refundDueAmount.toFixed(2)}
                {booking.refundDueReason ? ` — ${booking.refundDueReason}` : ""}
              </dd>
            </div>
          ) : null}
          {booking.meetGreetUpgrades?.length ? (
            <div className="col-span-2 rounded-xl border border-emerald/30 p-3" data-paid-meet-greet>
              <dt className="text-xs text-white/70">Meet &amp; Greet payments</dt>
              <dd className="mt-1 space-y-2 text-sm text-white">
                {booking.meetGreetUpgrades.map(upgrade => <p key={upgrade.token}>
                  {upgrade.airport} · {upgrade.leg === "return" ? "Return" : "Outbound"} collection · Paid £{upgrade.amount.toFixed(2)}<br />
                  <span className="break-all text-xs text-white/70">{upgrade.checkoutReference} · {upgrade.transactionCode || upgrade.transactionId || upgrade.checkoutId}</span>
                </p>)}
              </dd>
            </div>
          ) : null}
          {booking.lastUpdatedConfirmationError ? (
            <div className="col-span-2">
              <dt className="text-[11px] text-red-200/80">Confirmation email</dt>
              <dd className="text-red-100">
                Delivery failed — {booking.lastUpdatedConfirmationError}.
              </dd>
            </div>
          ) : null}
        </dl>

        {isActiveCard ? (
          <div className="mt-3 space-y-3">
            {renderJourneyControls(booking)}
            {moreOptions}
          </div>
        ) : (
          <div className="mt-3 space-y-3">
            {isClosed && !unsuccessfulPickup ? (
              <p className="text-sm text-white/60">
                This booking is {booking.status === "cancelled" || refundProgressLabel(booking.refundProgress) ? "cancelled" : "fully refunded"}.
                Journey evidence is retained.
              </p>
            ) : null}
            {moreOptions}
          </div>
        )}

        {diagnostics[booking.paymentReference] ? (
          <TrackingDiagnosticView report={diagnostics[booking.paymentReference]} />
        ) : null}
        {refundDiagnostics[booking.paymentReference] ? (
          <RefundDiagnosticView report={refundDiagnostics[booking.paymentReference]} />
        ) : null}
      </li>
    );
  }

  function renderOpsLeg(leg: OwnerOpsLeg, options: { compact: boolean }) {
    if (leg.source === "paid") {
      const booking = bookingsByRef.get(leg.bookingId);
      if (!booking) return null;
      return (
        <div key={`${leg.bookingId}-${leg.leg}`}>
          {renderBookingCard(booking, {
            compact: options.compact,
            displayLeg: leg.leg,
          })}
        </div>
      );
    }
    const job = bookingJobsById.get(leg.bookingId);
    const enquiryNav = resolveOwnerDisplayedLegNav({
      displayedLeg: leg.leg,
      pickupLabel: leg.pickup,
      dropoffLabel: leg.dropoff,
      airportCode: job?.airportCode,
      isFromAirport: job?.isFromAirport,
    });
    return (
      <li
        key={`${leg.source}-${leg.bookingId}-${leg.leg}`}
        className="rounded-2xl border border-amber-400/25 bg-amber-500/10 p-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-lg font-bold text-white">{leg.customerName || "Booking request"}</p>
            <p className="mt-1 text-sm text-white/70">
              {formatDisplayTripDate(leg.scheduledDate)} · pick up {leg.scheduledTime || "—"}
              {leg.bookingAmountGbp > 0 ? ` · ${formatOwnerOpsMoney(leg.bookingAmountGbp)}` : ""}
            </p>
            <p className="mt-1 text-xs font-semibold text-amber-100">
              Website booking request · awaiting payment
            </p>
          </div>
          <span className="shrink-0 rounded-full border border-amber-400/30 bg-amber-500/10 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-amber-100">
            Awaiting payment
          </span>
        </div>
        <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 text-sm text-white/80">
          <div>
            <dt className="text-[11px] text-white/40">Pickup</dt>
            <dd>
              <OwnerWazeAddressLink kind="pickup" point={enquiryNav.pickup} />
            </dd>
          </div>
          <div>
            <dt className="text-[11px] text-white/40">Destination</dt>
            <dd>
              <OwnerWazeAddressLink kind="destination" point={enquiryNav.destination} />
            </dd>
          </div>
          {job?.customerMobile ? (
            <div className="col-span-2">
              <dt className="text-[11px] text-white/40">Customer</dt>
              <dd>
                <OwnerCustomerCallWhatsApp phone={job.customerMobile} />
              </dd>
            </div>
          ) : null}
        </dl>
        {job ? (
          <button
            type="button"
            data-open-booking-request={job.id}
            onClick={() => openBookingRequest(job.id)}
            className="mt-3 inline-flex min-h-11 items-center text-sm font-semibold text-amber-100 underline"
          >
            Open booking request
          </button>
        ) : null}
      </li>
    );
  }

  const todayCompletedEarnedGbp =
    completedHistory.find((group) => group.label === "Today")?.earnedGbp || 0;

  const dayTitle = formatJobsDayTitle(activeDate);
  const showingToday = activeDate === todayYmd;

  return (
    <section className={mode === "day" ? "mb-6" : "mb-10"}>
      {gpsJob && <div className="mb-4 rounded-xl border border-emerald/30 p-4 text-sm text-white"><p>Live tracking: keep this page open. Locking your phone or switching apps may pause GPS.</p><button type="button" className="mt-3 rounded-xl bg-red-500/20 px-4 py-3 font-semibold text-red-100" onClick={() => {
        void postJourneyAction(ownerKey, gpsJob.token, "stop_tracking").then(() => { setGpsJob(null); setMessage("Tracking stopped. The customer can no longer see a live position."); }).catch(error => setError(error instanceof Error ? error.message : "Could not stop tracking; please retry."));
      }}>Stop sharing location</button></div>}
      {error ? (
        <p className="mb-4 rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-3 text-sm text-red-100">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="mb-4 rounded-xl border border-emerald/30 bg-emerald/10 px-4 py-3 text-sm text-emerald-light">
          {message}
        </p>
      ) : null}

      {mode === "day" ? (
        <section id="owner-day-jobs" aria-label="Jobs for the selected day" className="scroll-mt-24">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              {showingToday ? (
                <p className="text-xs font-bold uppercase tracking-wider text-emerald">Today</p>
              ) : null}
              <h2 className={`text-xl font-bold text-white ${showingToday ? "mt-1" : "uppercase"}`}>
                {dayTitle}
              </h2>
            </div>
            <div className="flex shrink-0 gap-2">
              <button
                type="button"
                onClick={() => onSelectedDateChange?.(todayYmd)}
                className={`min-h-11 rounded-xl px-3 text-sm font-bold ${
                  showingToday
                    ? "border border-white/15 text-white/70"
                    : "bg-emerald text-navy"
                }`}
              >
                Today
              </button>
              <button
                type="button"
                onClick={() => void load()}
                className="min-h-11 rounded-xl border border-white/15 px-3 text-sm font-semibold text-white"
              >
                Refresh
              </button>
            </div>
          </div>
          {loading ? (
            <p className="mt-3 text-sm text-white/60">Loading jobs…</p>
          ) : error && dayLegs.length === 0 ? null : dayLegs.length === 0 ? (
            <p className="mt-3 text-sm text-white/60">
              {showingToday ? "No jobs scheduled for today." : "No jobs scheduled for this day."}
            </p>
          ) : (
            <ul className="mt-3 space-y-3">
              {dayLegs.map((leg) => renderOpsLeg(leg, { compact: false }))}
            </ul>
          )}
        </section>
      ) : null}

      {mode === "admin" && loading ? (
        <p className="text-sm text-white/60">Loading jobs…</p>
      ) : mode === "admin" || mode === "past" ? (
        <div className="space-y-4">
          {mode === "admin" ? (
          <>
          <section aria-label="Today’s upcoming jobs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h4 className="text-base font-bold text-white">
                Today’s Upcoming Jobs ({todayUpcoming.length})
              </h4>
              <button
                type="button"
                onClick={() => void load()}
                className="min-h-11 shrink-0 rounded-xl border border-white/15 px-4 py-2 text-sm font-semibold text-white transition-colors hover:border-white/30"
              >
                Refresh
              </button>
            </div>
            {todayUpcoming.length === 0 ? (
              <p className="mt-2 text-sm text-white/55">
                No remaining journeys due today. Tomorrow and later bookings are under Future Jobs.
              </p>
            ) : (
              <ul className="mt-3 space-y-4">
                {todayUpcoming.map((leg) => renderOpsLeg(leg, { compact: false }))}
              </ul>
            )}
          </section>

          <section className="rounded-xl border border-white/10 bg-navy/40" aria-label="Today’s completed jobs">
            <button
              type="button"
              data-today-completed-toggle
              onClick={() => setTodayCompletedOpen((open) => !open)}
              aria-expanded={todayCompletedOpen}
              className="flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3 text-left"
            >
              <span className="text-sm font-bold text-white">
                Today’s Completed Jobs ({todayCompleted.length})
                {todayCompleted.length > 0
                  ? ` — ${formatOwnerOpsMoney(todayCompletedEarnedGbp)} earned`
                  : ""}
              </span>
              <span className="text-emerald" aria-hidden>
                {todayCompletedOpen ? "▲" : "▼"}
              </span>
            </button>
            {todayCompletedOpen ? (
              <div className="border-t border-white/10 px-3 pb-3 pt-3">
                {todayCompleted.length === 0 ? (
                  <p className="text-sm text-white/55">No journeys completed today yet.</p>
                ) : (
                  <ul className="space-y-4">
                    {todayCompleted.map((leg) => renderOpsLeg(leg, { compact: true }))}
                  </ul>
                )}
              </div>
            ) : null}
          </section>

          <section className="rounded-xl border border-white/10 bg-navy/40">
            <button
              type="button"
              onClick={() => setAwaitingOpen((open) => !open)}
              aria-expanded={awaitingOpen}
              className="flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3 text-left"
            >
              <span className="text-sm font-bold text-white">
                Awaiting Payment ({awaitingPaymentItems.length})
              </span>
              <span className="text-emerald" aria-hidden>
                {awaitingOpen ? "▲" : "▼"}
              </span>
            </button>
            {awaitingOpen ? (
              <div className="border-t border-white/10 px-3 pb-3 pt-3">
                <p className="mb-3 text-xs text-white/50">
                  Website booking requests start as awaiting payment until you mark them paid.
                  Today’s unpaid journeys still appear in Today’s Upcoming Jobs above.
                </p>
                {awaitingPaymentItems.length === 0 ? (
                  <p className="text-sm text-white/55">Nothing awaiting payment.</p>
                ) : (
                  <ul className="space-y-2">
                    {awaitingPaymentItems.map((item) => (
                      <li
                        key={`${item.source}-${item.id}`}
                        className="rounded-xl border border-amber-400/25 bg-amber-500/10 px-3 py-3"
                      >
                        <p className="text-sm font-semibold text-white">{item.label}</p>
                        <p className="mt-1 text-xs text-white/55">
                          {item.date || "No date"} · {item.reference}
                          {item.today ? " · also in Today’s Upcoming" : ""}
                        </p>
                        {item.source === "booking_job" ? (
                          <button
                            type="button"
                            data-open-booking-request={item.id}
                            onClick={() => openBookingRequest(item.id)}
                            className="mt-2 inline-flex min-h-11 items-center text-sm font-semibold text-amber-100 underline"
                          >
                            Open booking request
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}
          </section>

          <section className="rounded-xl border border-white/10 bg-navy/40">
            <div className="px-4 py-3">
              <h4 className="text-sm font-bold text-white">
                Future Jobs ({futureGroups.reduce((sum, group) => sum + group.count, 0)} legs)
              </h4>
              <p className="mt-1 text-xs text-white/45">
                Grouped by journey-leg date. Dates stay collapsed.
              </p>
            </div>
            {futureGroups.length === 0 ? (
              <p className="px-4 pb-3 text-sm text-white/55">No future journey legs scheduled.</p>
            ) : (
              <ul className="border-t border-white/10">
                {futureGroups.map((group) => {
                  const open = futureOpenDates[group.date] === true;
                  return (
                    <li key={group.date} className="border-b border-white/8 last:border-b-0">
                      <button
                        type="button"
                        onClick={() => toggleDateOpen(setFutureOpenDates, group.date)}
                        aria-expanded={open}
                        className="flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3 text-left"
                      >
                        <span className="text-sm font-semibold text-white">
                          {group.label} — {group.count} job{group.count === 1 ? "" : "s"}
                        </span>
                        <span className="text-emerald" aria-hidden>
                          {open ? "▲" : "▶"}
                        </span>
                      </button>
                      {open ? (
                        <ul className="space-y-4 px-3 pb-3">
                          {group.items.map((leg) => renderOpsLeg(leg, { compact: false }))}
                        </ul>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
          </>
          ) : mode === "past" ? (
          <section className="rounded-xl border border-white/10 bg-navy/40" data-owner-past-jobs>
            <div className="px-4 py-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-emerald">Past Jobs</p>
              <h4 className="text-sm font-bold text-white">Completed Jobs</h4>
              <p className="mt-1 text-xs text-white/45">
                Earlier completed journeys, by month. Today’s jobs stay on Jobs.
              </p>
            </div>
            <div className="space-y-2 border-t border-white/10 px-4 py-3">
              <label className="block text-sm text-white/70">
                Month
                <select
                  value={pastMonth}
                  onChange={(event) => setPastMonth(event.target.value)}
                  className="mt-1 min-h-12 w-full rounded-xl border border-white/15 bg-navy px-3 text-base text-white"
                >
                  <option value="all">All loaded months</option>
                  {pastMonths.map((month) => (
                    <option key={month.key} value={month.key}>
                      {month.label}
                    </option>
                  ))}
                </select>
              </label>
              <form
                className="flex flex-col gap-2 sm:flex-row"
                onSubmit={(event) => {
                  event.preventDefault();
                  void searchPastBooking();
                }}
              >
                <label className="block min-w-0 flex-1 text-sm text-white/70">
                  Booking reference
                  <input
                    value={pastQuery}
                    onChange={(event) => setPastQuery(event.target.value)}
                    placeholder="Search a reference"
                    className="mt-1 min-h-12 w-full rounded-xl border border-white/15 bg-navy px-3 text-base text-white"
                  />
                </label>
                <button
                  type="submit"
                  className="min-h-12 rounded-xl bg-emerald px-4 text-sm font-bold text-navy sm:self-end"
                >
                  Find
                </button>
              </form>
              {pastSearchError ? <p className="text-sm text-red-100">{pastSearchError}</p> : null}
              {pastSearchHit ? (
                <ul className="space-y-4">
                  {renderBookingCard(pastSearchHit, { compact: true })}
                </ul>
              ) : null}
            </div>
            {pastLoading && pastMonths.length === 0 ? (
              <p className="px-4 pb-3 text-sm text-white/55">Loading past jobs…</p>
            ) : visiblePastMonths.length === 0 ? (
              <p className="px-4 pb-3 text-sm text-white/55">
                No earlier completed journeys in this window.
              </p>
            ) : (
              <ul className="border-t border-white/10">
                {visiblePastMonths.map((month, monthIndex) => {
                  const monthOpen = openPastMonths[month.key] ?? monthIndex === 0;
                  return (
                    <li key={month.key} className="border-b border-white/8 last:border-b-0">
                      <button
                        type="button"
                        onClick={() =>
                          setOpenPastMonths((current) => ({
                            ...current,
                            [month.key]: !monthOpen,
                          }))
                        }
                        aria-expanded={monthOpen}
                        className="flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3 text-left"
                      >
                        <span className="text-sm font-semibold text-white">
                          {month.label} — {month.count} completed — {formatOwnerOpsMoney(month.earnedGbp)}
                        </span>
                        <span className="text-emerald" aria-hidden>
                          {monthOpen ? "▲" : "▶"}
                        </span>
                      </button>
                      {monthOpen ? (
                        <ul>
                          {month.days.map((group) => {
                            const open = historyOpenDates[group.date] === true;
                            return (
                              <li key={group.date} className="border-t border-white/8">
                                <button
                                  type="button"
                                  onClick={() => toggleDateOpen(setHistoryOpenDates, group.date)}
                                  aria-expanded={open}
                                  className="flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3 text-left"
                                >
                                  <span className="text-sm text-white">
                                    {group.label} — {group.count} completed
                                    {typeof group.earnedGbp === "number"
                                      ? ` — ${formatOwnerOpsMoney(group.earnedGbp)}`
                                      : ""}
                                  </span>
                                  <span className="text-emerald" aria-hidden>
                                    {open ? "▲" : "▶"}
                                  </span>
                                </button>
                                {open ? (
                                  <ul className="space-y-4 px-3 pb-3">
                                    {group.items.map((leg) => renderOpsLeg(leg, { compact: true }))}
                                  </ul>
                                ) : null}
                              </li>
                            );
                          })}
                        </ul>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
            {pastDaysLoaded < OWNER_JOBS_PAST_CAP_DAYS ? (
              <div className="px-4 pb-4">
                <button
                  type="button"
                  disabled={pastLoading}
                  onClick={() => void loadPast(pastDaysLoaded + OWNER_JOBS_PAST_PAGE_DAYS)}
                  className="min-h-12 w-full rounded-xl border border-white/15 px-4 text-sm font-semibold text-white disabled:opacity-60"
                >
                  {pastLoading ? "Loading…" : "Load earlier jobs"}
                </button>
              </div>
            ) : (
              <p className="px-4 pb-4 text-xs text-white/45">
                Showing the last {OWNER_JOBS_PAST_CAP_DAYS} days. Search a booking reference for anything older.
              </p>
            )}
          </section>
          ) : null}

          {mode === "admin" && refundsPending.length > 0 ? (
            <div className="border-t border-amber-400/20 pt-6">
              <h3 className="text-base font-bold text-amber-100">Refunds Pending</h3>
              <p className="mt-2 text-sm text-white/55">
                Bookings with a refund still due or needing retry — shown only when something is
                outstanding.
              </p>
              <ul className="mt-3 space-y-4">
                {refundsPending.map((booking) =>
                  renderBookingCard(booking, { compact: true }),
                )}
              </ul>
            </div>
          ) : null}

          {mode === "admin" && needsFinalize.length > 0 ? (
            <div className="rounded-xl border border-amber-400/35 bg-amber-500/10 p-4">
              <p className="text-sm text-white/85">
                {needsFinalize.length} SumUp PAID checkout
                {needsFinalize.length === 1 ? "" : "s"} waiting to finalize (email/calendar).
              </p>
              <ul className="mt-3 space-y-2 text-sm text-white/70">
                {needsFinalize.slice(0, 5).map((item) => (
                  <li key={item.checkoutId}>
                    £{item.amount.toFixed(2)} · {item.customerName} · {item.customerEmail}
                    <button
                      type="button"
                      disabled={recovering}
                      onClick={() => void handleRecover(item.checkoutId)}
                      className="ml-2 text-emerald underline disabled:opacity-60"
                    >
                      Finalize
                    </button>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                disabled={recovering}
                onClick={() => void handleRecover()}
                className="mt-3 min-h-11 w-full rounded-xl bg-amber-300 px-4 py-3 text-sm font-bold text-navy transition-colors hover:bg-amber-200 disabled:opacity-60 sm:w-auto"
              >
                {recovering ? "Recovering…" : "Recover PAID checkouts (no new charge)"}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {reopenConfirm
        ? (() => {
            const booking =
              bookings.find((entry) => entry.paymentReference === reopenConfirm.paymentReference) ??
              pastBookings.find(
                (entry) => entry.paymentReference === reopenConfirm.paymentReference,
              ) ??
              (pastSearchHit?.paymentReference === reopenConfirm.paymentReference
                ? pastSearchHit
                : null);
            if (!booking) return null;
            const milestones = displayedLegMilestones(booking, reopenConfirm.displayLeg);
            const restored = proposedStatusBeforeCompletion(milestones);
            const restoredLabel = ownerReopenStatusLabel(restored as JourneyStatus);
            const pickupDate =
              reopenConfirm.displayLeg === "return"
                ? booking.returnDate || booking.tripDate
                : booking.tripDate;
            const pickupTime =
              reopenConfirm.displayLeg === "return"
                ? booking.returnTime || booking.tripTime
                : booking.tripTime;
            const busy = busyRef === booking.paymentReference;
            return (
              <div
                className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-4 sm:items-center"
                data-owner-reopen-modal
                role="dialog"
                aria-modal="true"
                aria-labelledby="reopen-job-title"
              >
                <div className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-2xl border border-amber-400/40 bg-navy p-5 shadow-2xl">
                  <h3 id="reopen-job-title" className="text-lg font-bold text-white">
                    Reopen this job?
                  </h3>
                  <p className="mt-2 text-sm leading-relaxed text-white/75">
                    This will return the journey to its state before it was marked Completed.
                    Payment and booking details will not be changed.
                  </p>
                  <dl className="mt-4 space-y-2 text-sm text-white/80">
                    <div className="flex justify-between gap-3">
                      <dt className="text-white/45">Customer</dt>
                      <dd className="text-right font-semibold text-white">{booking.customerName}</dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-white/45">Booking reference</dt>
                      <dd className="text-right font-semibold text-white">
                        {booking.paymentReference}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-white/45">Pickup</dt>
                      <dd className="text-right font-semibold text-white">
                        {formatDisplayTripDate(pickupDate)}
                        {pickupTime ? ` · ${pickupTime}` : ""}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-white/45">Current status</dt>
                      <dd className="text-right font-semibold text-white">Completed</dd>
                    </div>
                    <div className="flex justify-between gap-3">
                      <dt className="text-white/45">Restored status</dt>
                      <dd className="text-right font-semibold text-amber-100" data-owner-reopen-restored>
                        {restoredLabel}
                      </dd>
                    </div>
                  </dl>
                  <div className="mt-5 flex flex-col gap-2">
                    <button
                      type="button"
                      data-owner-reopen-cancel
                      disabled={busy}
                      autoFocus
                      onClick={() => setReopenConfirm(null)}
                      className="min-h-12 w-full rounded-xl bg-white px-4 py-3 text-sm font-bold text-navy disabled:opacity-60"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      data-owner-reopen-confirm
                      disabled={busy}
                      onClick={() => void handleReopenJob(booking, milestones.token)}
                      className="min-h-12 w-full rounded-xl border border-amber-300/70 bg-transparent px-4 py-3 text-sm font-bold text-amber-100 disabled:opacity-60"
                    >
                      {busy ? "Reopening…" : "Reopen Job"}
                    </button>
                  </div>
                </div>
              </div>
            );
          })()
        : null}

      {editingBooking ? (
        <OwnerEditBookingModal
          ownerKey={ownerKey}
          booking={editingBooking}
          onClose={() => setEditingBooking(null)}
          onError={setError}
          onSaved={(updated, extras) => {
            setBookings((current) =>
              current.map((entry) =>
                entry.paymentReference === updated.paymentReference
                  ? { ...entry, ...updated }
                  : entry,
              ),
            );
            setPastBookings((current) =>
              current.map((entry) =>
                entry.paymentReference === updated.paymentReference
                  ? { ...entry, ...updated }
                  : entry,
              ),
            );
            setPastSearchHit((current) =>
              current?.paymentReference === updated.paymentReference
                ? { ...current, ...updated }
                : current,
            );
            setEditingBooking(null);
            setOfferUpdatedConfirmationRef(updated.paymentReference);
            setFareAdjustMessage(
              extras.fareMayNeedManualAdjustment
                ? extras.fareAdjustmentMessage ||
                    "Fare may need a manual SumUp adjustment — payment was preserved."
                : "",
            );
            setMessage(
              extras.fareMayNeedManualAdjustment
                ? extras.fareAdjustmentMessage ||
                    "Booking updated. Fare may need a manual adjustment."
                : "Booking updated successfully.",
            );
          }}
        />
      ) : null}
      {mode === "admin" ? (
        <p className="mt-6 border-t border-white/10 pt-3 text-xs text-white/55">
          Owner tools:{" "}
          <a
            href="/owner/refund-test/"
            data-owner-refund-test-link="true"
            className="font-semibold text-white/75 underline underline-offset-2 hover:text-white"
          >
            Refund Test (Stripe test mode, no real money)
          </a>
          . Test payments only. Never refunds or notifies a real customer.
        </p>
      ) : null}
    </section>
  );
}
