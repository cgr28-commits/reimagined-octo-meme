"use client";

import dynamic from "next/dynamic";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import Footer from "@/components/Footer";
import OwnerPortalHeader from "@/components/OwnerPortalHeader";
import OwnerBookingJobsPanel from "@/components/OwnerBookingJobsPanel";
import OwnerPaidBookingsPanel from "@/components/OwnerPaidBookingsPanel";
import OwnerAmendmentTestPanel from "@/components/OwnerAmendmentTestPanel";
import OwnerShortNoticePanel from "@/components/OwnerShortNoticePanel";
import OwnerPersonalQuotesPanel from "@/components/OwnerPersonalQuotesPanel";
import {
  personalQuotePrefillFromBooking,
  savePersonalQuotePrefill,
} from "@/lib/personal-quote-prefill";
import OwnerA2aQuotesPanel from "@/components/OwnerA2aQuotesPanel";
import OwnerBespokeRequestsPanel from "@/components/OwnerBespokeRequestsPanel";
import OwnerGolfEnquiriesPanel from "@/components/OwnerGolfEnquiriesPanel";
import OwnerEmailCentrePanel from "@/components/OwnerEmailCentrePanel";
import OwnerBelfastEventsPanel from "@/components/OwnerBelfastEventsPanel";
import OwnerEventToursPanel from "@/components/OwnerEventToursPanel";
import OwnerWhatsAppChatsPanel from "@/components/OwnerWhatsAppChatsPanel";
import OwnerWhatsAppMessageCentre from "@/components/OwnerWhatsAppMessageCentre";
import OwnerMarketingPanel from "@/components/OwnerMarketingPanel";
import OwnerChristmasVideoPanel from "@/components/OwnerChristmasVideoPanel";
import OwnerPromoCodesPanel from "@/components/OwnerPromoCodesPanel";
import OwnerInboxPanel from "@/components/OwnerInboxPanel";
import OwnerGoogleAdsFeedPanel from "@/components/OwnerGoogleAdsFeedPanel";
import OwnerEmailCustomerModal from "@/components/OwnerEmailCustomerModal";
import OwnerBookingCalendar from "@/components/OwnerBookingCalendar";
import OwnerAccountProfilePanel from "@/components/OwnerAccountProfilePanel";
import OwnerFinancialSummaryPanel from "@/components/OwnerFinancialSummaryPanel";
import OwnerDriverPaymentsPanel from "@/components/OwnerDriverPaymentsPanel";
import OwnerTapScanPanel from "@/components/OwnerTapScanPanel";
import DriverPayPanel from "@/components/DriverPayPanel";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import OwnerMobileApp, { BottomNav, type OwnerMobileTab } from "@/components/owner-mobile/OwnerMobileApp";
import ownerMobileStyles from "@/components/owner-mobile/OwnerMobile.module.css";
import { BackIcon as OwnerMobileBackIcon } from "@/components/owner-mobile/OwnerMobileIcons";
import OwnerDashboardToolSwitcher, {
  OwnerDashboardMoreMenu,
  OWNER_MORE_DESTINATIONS,
  OwnerToolBackBar,
  type OwnerDashboardToolTab,
} from "@/components/OwnerDashboardToolSwitcher";
import OwnerSmartAvailabilityPanel from "@/components/OwnerSmartAvailabilityPanel";
import OwnerEmptyLegsPanel from "@/components/OwnerEmptyLegsPanel";

import OwnerLiveAvailabilityCard from "@/components/OwnerLiveAvailabilityCard";
import OwnerPricingPanel from "@/components/OwnerPricingPanel";
import OwnerPostcodePricingPanel from "@/components/OwnerPostcodePricingPanel";
import NameBoardPanel, { type NameBoardPrefill } from "@/components/NameBoardPanel";
import type { MapMarker, MapRoutePoint } from "@/components/LiveTrackMap";
import {
  customerTelHref,
  DRIVER_PORTAL_SESSION_STORAGE_KEY,
  googleMapsNavigateUrl,
  sequentialDriverJourneyActions,
} from "../../../shared/driver-portal-access";
import {
  buildWhatsAppDriverDetailsLink,
  ASSIGNMENTS_UNCONFIRMED,
  fetchDriverJobs,
  postDriverLocation,
  setDriverSharing,
  postJourneyAction,
  fetchJourneySession,
  fetchJourneyEvidence,
  JOURNEY_ACTION_LABELS,
  updateDriverBooking,
  verifyDriverAccessKey,
  fetchDriverStatus,
  assignJobToDriver,
  deassignJob,
  respondToJobAssignment,
  fetchDriverRoster,
  fetchDriverLocationHistory,
  exchangeDriverPortalAccess,
  signOutDriverPortalSession,
  isCompanySessionToken,
  isDriverPortalSessionToken,
  rememberCompanyAccessKey,
  fetchDriverVehicleProfiles,
  fetchDriverVehicle,
  saveDriverVehicle,
  type DriverJob,
  type DriverVehicleProfile,
  type JourneyAction,
  type JourneyEvidencePack,
} from "@/lib/tracking-api";
import OwnerCancelRefundModal from "@/components/OwnerCancelRefundModal";
import { markBookingRefundedExternally, refundSentLabel, type RefundIssueResponse } from "@/lib/refund-api";
import { remainingCashDueGbp } from "../../../shared/deposit-cash";
import { formatGbpAmount } from "../../../shared/gbp";
import {
  fetchOwnerPaidBooking,
  markPaidBookingCashCollected,
  type OwnerPaidBookingSummary,
} from "@/lib/paid-bookings-api";
import { canMarkExternalRefund, isOperationallyCancelled } from "../../../shared/refund-ops";
import { DEMO_DRIVER_KEY, DEMO_DRIVER_NAME, DEMO_OWNER_KEY, DEMO_ROSTER } from "@/lib/tracking-demo";
import { SERVICE_FLAGS, SITE } from "@/lib/data";
import {
  buildArrivedPickupWhatsAppLink,
  buildArrivedPickupWhatsAppMessage,
  isAirportPickupLabel,
} from "../../../shared/arrival-whatsapp";
import { driverProfileComplete } from "../../../shared/driver-vehicle";

/**
 * Smart Journey (owner-only planning diary). Loaded only in builds with
 * NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD=1; the flag is read inline so production builds leave the
 * panel out of the site completely.
 */
const OwnerSmartJourneyPanel =
  process.env.NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD === "1"
    ? dynamic(() => import("@/components/OwnerSmartJourneyPanel"), { ssr: false })
    : () => null;

/** Social Media Centre (owner-only drafts): same pattern, left out of production builds completely. */
const OwnerSocialCentrePanel =
  process.env.NEXT_PUBLIC_SOCIAL_CENTRE_DASHBOARD === "1"
    ? dynamic(() => import("@/components/social-centre/OwnerSocialCentrePanel"), { ssr: false })
    : () => null;

/** Mirror of shared DRIVER_GPS_STALE_MS — warn when browser GPS stops updating. */
const DRIVER_GPS_STALE_MS = 2 * 60 * 1000;

function readDemoQueryParam(): "owner" | "driver" | null {
  if (typeof window === "undefined") {
    return null;
  }

  const value = new URLSearchParams(window.location.search).get("demo")?.trim().toLowerCase();
  if (value === "owner" || value === "driver") {
    return value;
  }

  return null;
}

const LiveTrackMap = dynamic(() => import("@/components/LiveTrackMap"), {
  ssr: false,
  loading: () => (
    <div className="flex h-64 items-center justify-center rounded-xl bg-white/[0.03] text-white/60 sm:h-80">
      Loading map…
    </div>
  ),
});

/*
 * My Jobs session with an opt-in "Remember me on this iPhone" (owner, 30 Dec 2026).
 * Remembered: localStorage (30 days rolling on the server, at most 90). Not remembered: sessionStorage
 * (12 hours on the server). iOS can restore a closed tab or app, so the server's expiry is what counts.
 * Only the session token is kept, never a link, key or password. The company access key is swapped for a session of its
 * own when it is remembered (#1471); not remembered, it is kept for this tab only, as before.
 */
function readPortalSession(): string {
  try {
    const shortLived = window.sessionStorage.getItem(DRIVER_PORTAL_SESSION_STORAGE_KEY)?.trim() ?? "";
    if (isDriverPortalSessionToken(shortLived)) return shortLived;
    const remembered = window.localStorage.getItem(DRIVER_PORTAL_SESSION_STORAGE_KEY)?.trim() ?? "";
    return isDriverPortalSessionToken(remembered) ? remembered : "";
  } catch {
    return "";
  }
}

function storePortalSession(token: string, remember: boolean): void {
  try {
    if (remember) {
      window.localStorage.setItem(DRIVER_PORTAL_SESSION_STORAGE_KEY, token);
      window.sessionStorage.removeItem(DRIVER_PORTAL_SESSION_STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(DRIVER_PORTAL_SESSION_STORAGE_KEY, token);
      window.localStorage.removeItem(DRIVER_PORTAL_SESSION_STORAGE_KEY);
    }
  } catch {
    // Private browsing: the session lasts for this page only.
  }
}

function clearPortalSession(): void {
  try {
    window.sessionStorage.removeItem(DRIVER_PORTAL_SESSION_STORAGE_KEY);
    window.localStorage.removeItem(DRIVER_PORTAL_SESSION_STORAGE_KEY);
  } catch {
    /* nothing stored */
  }
}

const DRIVER_KEY_STORAGE = "matni-driver-key";
const OWNER_KEY_STORAGE = "matni-owner-key";
/** Owner key kept across visits when "Remember this device" is ticked; cleared on sign out. */
const OWNER_REMEMBERED_KEY_STORAGE = "matni-owner-key-remembered";
/** Which owner dashboard layout this device uses ("mobile" or "classic"). */
const OWNER_UI_STORAGE = "matni-owner-ui";

function readRememberedOwnerKey(): string {
  try {
    return window.localStorage.getItem(OWNER_REMEMBERED_KEY_STORAGE)?.trim() ?? "";
  } catch {
    return "";
  }
}

function forgetRememberedOwnerKey(): void {
  try {
    window.localStorage.removeItem(OWNER_REMEMBERED_KEY_STORAGE);
  } catch {
    // Storage can be unavailable (private browsing); nothing to forget.
  }
}

function portalKeyStorage(portal: "owner" | "driver"): string {
  return portal === "owner" ? OWNER_KEY_STORAGE : DRIVER_KEY_STORAGE;
}

/** "past" is the assigned driver's own job history (last 120 days). */
type DashboardView = "today" | "upcoming" | "date" | "past";

function todayLondonDate(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function shiftLondonDate(dateStr: string, days: number): string {
  const base = new Date(`${dateStr}T12:00:00Z`);
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

function formatDateHeading(dateStr: string): string {
  return new Date(`${dateStr}T12:00:00Z`).toLocaleDateString("en-GB", {
    timeZone: "Europe/London",
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

function groupJobsByDate(jobs: DriverJob[]): Array<{ date: string; jobs: DriverJob[] }> {
  const groups = new Map<string, DriverJob[]>();

  for (const job of jobs) {
    const existing = groups.get(job.tripDate) ?? [];
    existing.push(job);
    groups.set(job.tripDate, existing);
  }

  return Array.from(groups.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, groupedJobs]) => ({
      date,
      jobs: groupedJobs.sort((a, b) => a.pickupAt.localeCompare(b.pickupAt)),
    }));
}

function isOwnerCompletedDriverJob(job: DriverJob): boolean {
  return (
    job.bookingStatus === "refunded" ||
    job.bookingStatus === "cancelled" ||
    (job.journeyStatus ?? "") === "completed"
  );
}

function groupOwnerJobsByDateWithCompleted(
  jobs: DriverJob[],
): Array<{ date: string; upcoming: DriverJob[]; completed: DriverJob[] }> {
  const groups = new Map<string, { upcoming: DriverJob[]; completed: DriverJob[] }>();

  for (const job of jobs) {
    const date = job.tripDate || "unknown";
    const bucket = groups.get(date) ?? { upcoming: [], completed: [] };
    if (isOwnerCompletedDriverJob(job)) {
      bucket.completed.push(job);
    } else {
      bucket.upcoming.push(job);
    }
    groups.set(date, bucket);
  }

  return Array.from(groups.entries())
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, bucket]) => ({
      date,
      upcoming: bucket.upcoming.slice().sort((a, b) => a.pickupAt.localeCompare(b.pickupAt)),
      completed: bucket.completed.slice().sort((a, b) => a.pickupAt.localeCompare(b.pickupAt)),
    }));
}

function jobMapMarkers(
  job: DriverJob,
  options: { isActiveDriver: boolean; isOwner: boolean },
): MapMarker[] {
  const markers: MapMarker[] = [];

  if (job.driver) {
    if (options.isActiveDriver) {
      markers.push({
        lat: job.driver.lat,
        lng: job.driver.lng,
        label: "You (driver)",
      });
    } else if (options.isOwner) {
      markers.push({
        lat: job.driver.lat,
        lng: job.driver.lng,
        label: `${job.activeDriverName ?? "Driver"} (driver)`,
      });
    }
  }

  if (job.customer) {
    markers.push({
      lat: job.customer.lat,
      lng: job.customer.lng,
      label: `${job.customerName} (customer)`,
    });
  }

  return markers;
}

function flightStatusClass(status?: string): string {
  const normalised = status?.toLowerCase() ?? "";
  if (normalised.includes("land") || normalised.includes("arriv")) {
    return "bg-emerald/15 text-emerald";
  }
  if (normalised.includes("delay") || normalised.includes("late")) {
    return "bg-amber-500/15 text-amber-200";
  }
  if (normalised.includes("cancel")) {
    return "bg-red-500/15 text-red-200";
  }
  return "bg-white/10 text-white/70";
}

function DriverFlightPanel({
  job,
  onRefresh,
  refreshing,
}: {
  job: DriverJob;
  onRefresh?: () => void;
  refreshing?: boolean;
}) {
  if (!job.isAirportPickup) {
    return null;
  }

  if (!job.flightNumber) {
    return (
      <div className="mt-4 rounded-xl border border-white/10 bg-navy/40 px-4 py-3 text-sm text-white/60">
        Airport pickup — no flight number was provided for this booking.
      </div>
    );
  }

  if (!job.flight) {
    return (
      <div className="mt-4 rounded-xl border border-white/10 bg-navy/40 px-4 py-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-emerald">Incoming flight</p>
            <p className="mt-1 text-lg font-bold text-white">{job.flightNumber}</p>
            <p className="mt-1 text-sm text-white/60">
              Live flight status is not available right now. Check the airport arrivals board before
              pickup.
            </p>
            {job.airportCode === "DUB" ? (
              <p className="mt-2 text-sm text-white/80">
                Dublin pickup:{" "}
                {job.dublinArrivalTerminal === "T1"
                  ? "Terminal 1"
                  : job.dublinArrivalTerminal === "T2"
                    ? "Terminal 2"
                    : "Terminal needs confirmation"}
              </p>
            ) : null}
          </div>
          {onRefresh && (
            <button
              type="button"
              disabled={refreshing}
              onClick={onRefresh}
              className="rounded-xl border border-white/15 px-3 py-2 text-xs font-semibold text-white transition-colors hover:border-white/30 disabled:opacity-60"
            >
              {refreshing ? "Refreshing…" : "Refresh flight"}
            </button>
          )}
        </div>
      </div>
    );
  }

  const { flight } = job;

  return (
    <div className="mt-4 rounded-xl border border-emerald/20 bg-emerald/5 px-4 py-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-emerald">Incoming flight</p>
          <p className="mt-1 text-lg font-bold text-white">
            {flight.flightNumber} · {flight.airline}
          </p>
          <p className="mt-1 text-sm text-white/70">
            {flight.departureAirport} → {flight.arrivalAirport}
          </p>
        </div>
        <div className="flex flex-col items-end gap-2">
          {flight.status && (
            <span
              className={`rounded-full px-3 py-1 text-xs font-semibold uppercase tracking-wider ${flightStatusClass(flight.status)}`}
            >
              {flight.status}
            </span>
          )}
          {onRefresh && (
            <button
              type="button"
              disabled={refreshing}
              onClick={onRefresh}
              className="rounded-xl border border-white/15 px-3 py-2 text-xs font-semibold text-white transition-colors hover:border-white/30 disabled:opacity-60"
            >
              {refreshing ? "Refreshing…" : "Refresh flight"}
            </button>
          )}
        </div>
      </div>
      <p className="mt-3 text-sm text-white/80">
        Scheduled arrival:{" "}
        <span className="font-semibold text-white">{flight.scheduledTime}</span>
        {" · "}
        {flight.airportName} ({flight.airportCode})
      </p>
      {flight.expectedTime && flight.delayMinutes != null && flight.delayMinutes !== 0 ? (
        <p className={`mt-1 text-sm font-semibold ${flight.delayMinutes > 0 ? "text-amber-300" : "text-emerald"}`}>
          {flight.actualReported ? "Landed" : "Expected"}: {flight.expectedTime} (
          {flight.delayMinutes > 0 ? `${flight.delayMinutes} min late` : `${Math.abs(flight.delayMinutes)} min early`})
        </p>
      ) : flight.expectedTime && flight.actualReported ? (
        <p className="mt-1 text-sm font-semibold text-emerald">Landed: {flight.expectedTime}</p>
      ) : null}
      <p className="mt-2 text-xs text-white/50">
        60 minutes complimentary waiting applies from actual landing time.
      </p>
      {job.airportCode === "DUB" ? (
        <p className="mt-2 text-sm text-white/80">
          Dublin pickup:{" "}
          {job.dublinArrivalTerminal === "T1"
            ? "Terminal 1"
            : job.dublinArrivalTerminal === "T2"
              ? "Terminal 2"
              : "Terminal needs confirmation"}
        </p>
      ) : null}
    </div>
  );
}

function assignmentSummary(job: DriverJob): string {
  switch (job.assignmentStatus ?? "unassigned") {
    case "pending":
      return `Awaiting ${job.assignedDriverName ?? "driver"} to accept`;
    case "accepted":
      return `Assigned to ${job.assignedDriverName ?? "driver"}`;
    case "declined":
      return `${job.assignedDriverName ?? "Driver"} declined`;
    default:
      return "Unassigned";
  }
}

function assignmentBadgeClass(status: DriverJob["assignmentStatus"]): string {
  switch (status ?? "unassigned") {
    case "pending":
      return "bg-amber-500/15 text-amber-200";
    case "accepted":
      return "bg-emerald/15 text-emerald";
    case "declined":
      return "bg-red-500/15 text-red-200";
    default:
      return "bg-white/10 text-white/50";
  }
}

function savedDriverLine(profile: {
  displayName: string;
  colour: string;
  make: string;
  model: string;
  registration: string;
}): string {
  return `Saved · ${profile.displayName.trim()} · ${profile.colour.trim()} ${profile.make.trim()} ${profile.model.trim()} · ${profile.registration.trim()}`;
}

function driverProfileEmailNotice(result: {
  emailSent?: boolean;
  emailWarning?: string;
  profile: { email: string };
}): string | null {
  if (result.emailSent) {
    return `Confirmation emailed to ${result.profile.email}.`;
  }
  if (result.emailWarning) {
    return `Saved on the server, but the confirmation email could not be sent: ${result.emailWarning}`;
  }
  return null;
}

function DriverProfilePanel({
  accessKey,
  isOwner,
  driverName,
  defaultCollapsed = false,
}: {
  accessKey: string;
  isOwner: boolean;
  driverName: string | null;
  defaultCollapsed?: boolean;
}) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const [profiles, setProfiles] = useState<
    Array<{ profileKey: string; displayName: string; complete?: boolean }>
  >([]);
  const [selectedProfile, setSelectedProfile] = useState(
    isOwner ? "owner" : (driverName ?? "").trim().toLowerCase().replace(/\s+/g, "-"),
  );
  const [form, setForm] = useState({
    displayName: "",
    email: "",
    mobile: "",
    make: "",
    model: "",
    colour: "",
    registration: "",
  });
  const [creating, setCreating] = useState(false);
  const [createForm, setCreateForm] = useState({
    displayName: "",
    email: "",
    mobile: "",
    make: "",
    model: "",
    colour: "",
    registration: "",
  });
  const [profileComplete, setProfileComplete] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [emailNotice, setEmailNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const justSavedKey = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    void fetchDriverVehicleProfiles(accessKey)
      .then((nextProfiles) => {
        if (cancelled) {
          return;
        }

        // Owner account profile is the default journey driver — do not show the
        // "owner" slot here (avoids duplicate data entry). Additional drivers only.
        const visible = isOwner
          ? nextProfiles.filter((entry) => entry.profileKey !== "owner")
          : nextProfiles;

        setProfiles(visible);
        setSelectedProfile((current) => {
          if (
            current &&
            visible.some(
              (entry) =>
                entry.profileKey === current && (!isOwner || entry.complete),
            )
          ) {
            return current;
          }
          if (!isOwner && driverName) {
            const key = driverName.trim().toLowerCase().replace(/\s+/g, "-");
            if (visible.some((entry) => entry.profileKey === key)) {
              return key;
            }
          }
          // Owner: never auto-open an incomplete roster stub (that caused duplicate forms).
          if (isOwner) {
            return visible.find((entry) => entry.complete)?.profileKey ?? "";
          }
          return visible[0]?.profileKey ?? "";
        });
        if (visible.length === 0 || (isOwner && !visible.some((entry) => entry.complete))) {
          setLoading(false);
          setProfileComplete(true);
          setCollapsed(true);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError("Could not load vehicle profiles.");
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [accessKey, driverName, isOwner]);

  useEffect(() => {
    if (!selectedProfile) {
      if (isOwner) {
        setLoading(false);
        setProfileComplete(true);
      }
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    if (justSavedKey.current !== selectedProfile) {
      justSavedKey.current = null;
      setMessage(null);
      setEmailNotice(null);
    }

    void fetchDriverVehicle(accessKey, selectedProfile)
      .then((profile) => {
        if (cancelled) {
          return;
        }

        const fallbackName =
          selectedProfile === "owner"
            ? "Owner"
            : profiles.find((entry) => entry.profileKey === selectedProfile)?.displayName ??
              selectedProfile;

        if (profile) {
          setForm({
            displayName: profile.displayName || fallbackName,
            email: profile.email ?? "",
            mobile: profile.mobile ?? "",
            make: profile.make ?? "",
            model: profile.model ?? "",
            colour: profile.colour ?? "",
            registration: profile.registration ?? "",
          });
          const complete = Boolean(
            profile.displayName?.trim() &&
              profile.email?.trim() &&
              profile.mobile?.trim() &&
              profile.make?.trim() &&
              profile.model?.trim() &&
              profile.colour?.trim() &&
              profile.registration?.trim(),
          );
          setProfileComplete(complete);
          setSavedAt(profile.updatedAt ?? null);
          if (complete) {
            setCollapsed(true);
          }
        } else {
          setForm({
            displayName: fallbackName,
            email: "",
            mobile: "",
            make: "",
            model: "",
            colour: "",
            registration: "",
          });
          setProfileComplete(false);
          setSavedAt(null);
          setCollapsed(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setError("Could not load saved vehicle details.");
          setProfileComplete(false);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [accessKey, selectedProfile, profiles, isOwner]);

  const saveProfile = async () => {
    if (!selectedProfile?.trim()) {
      setError(
        isOwner
          ? "Add or select an additional driver before saving. Your Owner profile is already the default."
          : "Missing driver profile key.",
      );
      return;
    }

    setSaving(true);
    setMessage(null);
    setError(null);

    try {
      const result = await saveDriverVehicle(accessKey, {
        profile: selectedProfile,
        displayName: form.displayName,
        email: form.email,
        mobile: form.mobile,
        make: form.make,
        model: form.model,
        colour: form.colour,
        registration: form.registration,
      });

      if (!result.profile?.profileKey) {
        throw new Error("Save did not return a stored driver profile");
      }

      setForm({
        displayName: result.profile.displayName,
        email: result.profile.email,
        mobile: result.profile.mobile ?? "",
        make: result.profile.make,
        model: result.profile.model,
        colour: result.profile.colour,
        registration: result.profile.registration,
      });
      justSavedKey.current = result.profile.profileKey;
      setSelectedProfile(result.profile.profileKey);
      setProfileComplete(true);
      setSavedAt(result.profile.updatedAt ?? new Date().toISOString());
      setCollapsed(true);
      setProfiles((current) => {
        const next = current.filter((entry) => entry.profileKey !== result.profile.profileKey);
        next.unshift({
          profileKey: result.profile.profileKey,
          displayName: result.profile.displayName,
          complete: true,
        });
        return next;
      });

      const savedLine = savedDriverLine(result.profile);
      setMessage(savedLine);
      setEmailNotice(driverProfileEmailNotice(result));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save driver profile");
      setProfileComplete(false);
    } finally {
      setSaving(false);
    }
  };

  const openAddDriver = () => {
    setCreating(true);
    setCreateForm({
      displayName: "",
      email: "",
      mobile: "",
      make: "",
      model: "",
      colour: "",
      registration: "",
    });
    setError(null);
    setMessage(null);
    setEmailNotice(null);
  };

  const cancelAddDriver = () => {
    setCreating(false);
    setError(null);
  };

  const saveNewDriver = async () => {
    const displayName = createForm.displayName.trim();
    const email = createForm.email.trim();
    const mobile = createForm.mobile.trim();
    const make = createForm.make.trim();
    const model = createForm.model.trim();
    const colour = createForm.colour.trim();
    const registration = createForm.registration.trim();

    if (!displayName || !email || !mobile || !make || !model || !colour || !registration) {
      setError("Name, email, mobile, make, model, colour, and registration are all required");
      return;
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setError("A valid driver email address is required");
      return;
    }

    setSaving(true);
    setMessage(null);
    setError(null);
    setEmailNotice(null);

    try {
      const result = await saveDriverVehicle(accessKey, {
        createNew: true,
        displayName,
        email,
        mobile,
        make,
        model,
        colour,
        registration,
      });

      if (!result.profile?.profileKey || result.profile.profileKey === "owner") {
        throw new Error("Save did not return a new driver profile");
      }

      const savedForm = {
        displayName: result.profile.displayName,
        email: result.profile.email,
        mobile: result.profile.mobile ?? "",
        make: result.profile.make,
        model: result.profile.model,
        colour: result.profile.colour,
        registration: result.profile.registration,
      };
      setForm(savedForm);
      justSavedKey.current = result.profile.profileKey;
      setSelectedProfile(result.profile.profileKey);
      setProfileComplete(true);
      setSavedAt(result.profile.updatedAt ?? new Date().toISOString());
      setCollapsed(true);
      setCreating(false);
      setProfiles((current) => {
        const next = current.filter((entry) => entry.profileKey !== result.profile.profileKey);
        next.unshift({
          profileKey: result.profile.profileKey,
          displayName: result.profile.displayName,
          complete: true,
        });
        return next;
      });
      setMessage(savedDriverLine(result.profile));
      setEmailNotice(driverProfileEmailNotice(result));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save driver profile");
    } finally {
      setSaving(false);
    }
  };

  const showSetupPrompt = !loading && !profileComplete && Boolean(selectedProfile) && !creating;
  // Owner managing additional drivers can collapse when complete — do not force the editor open.
  // When there are no additional drivers, keep the default-driver notice visible (no empty form).
  const ownerUsingDefaultDriver = isOwner && !selectedProfile;
  const incompleteAdditional = isOwner
    ? profiles.filter((entry) => !entry.complete)
    : [];
  const showEditor =
    !creating && !ownerUsingDefaultDriver && (!collapsed || showSetupPrompt);

  return (
    <section className="mb-8 min-w-0 overflow-x-hidden rounded-2xl border border-white/10 bg-white/[0.03] p-6 sm:p-8">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-bold text-white">
            {isOwner ? "Additional drivers (optional)" : "Your driver profile"}
          </h2>
          <p className="mt-2 text-sm text-white/60">
            {isOwner
              ? "Your Owner profile above is the default driver for journeys and customer tracking. Add another driver here only if someone else will drive a job."
              : "Save your name, email, mobile, and vehicle details. They are stored on the server and restored on your next login."}
          </p>
          {isOwner && ownerUsingDefaultDriver && !loading ? (
            <p className="mt-3 text-sm text-emerald">
              Using Owner profile as the default driver. No separate driver entry needed.
            </p>
          ) : null}
          {isOwner && ownerUsingDefaultDriver && incompleteAdditional.length > 0 ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {incompleteAdditional.map((profile) => (
                <button
                  key={profile.profileKey}
                  type="button"
                  onClick={() => {
                    setSelectedProfile(profile.profileKey);
                    setCollapsed(false);
                    setProfileComplete(false);
                  }}
                  className="rounded-xl border border-white/15 px-3 py-2 text-xs font-semibold text-white/80 transition-colors hover:border-white/30"
                >
                  Set up {profile.displayName}
                </button>
              ))}
            </div>
          ) : null}
          {profileComplete && collapsed && selectedProfile && !creating ? (
            <p className="mt-3 text-sm text-emerald">
              Saved · {form.displayName} · {form.colour} {form.make} {form.model} ·{" "}
              {form.registration}
            </p>
          ) : null}
          {emailNotice && !creating ? (
            <p className="mt-2 text-sm text-white/70">{emailNotice}</p>
          ) : null}
          {showSetupPrompt ? (
            <p className="mt-3 text-sm text-amber-100">
              {isOwner
                ? "This additional driver’s details are not saved yet — enter the fields below and press Save."
                : "Driver details are not saved yet — enter the fields below and press Save."}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isOwner && !creating ? (
            <button
              type="button"
              onClick={openAddDriver}
              className="rounded-xl bg-emerald px-4 py-2 text-sm font-semibold text-navy transition-colors hover:bg-emerald/90"
            >
              + Add driver
            </button>
          ) : null}
          {isOwner && selectedProfile ? (
            <button
              type="button"
              onClick={() => {
                setSelectedProfile("");
                setCollapsed(true);
                setProfileComplete(true);
                setMessage(null);
                setError(null);
              }}
              className="rounded-xl border border-white/15 px-4 py-2 text-sm font-semibold text-white transition-colors hover:border-white/30"
            >
              Use Owner profile
            </button>
          ) : null}
          {profileComplete && selectedProfile ? (
            <span className="rounded-full border border-emerald/40 bg-emerald/15 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-emerald">
              Saved
            </span>
          ) : null}
          {!showSetupPrompt && selectedProfile ? (
            <button
              type="button"
              onClick={() => setCollapsed((current) => !current)}
              className="rounded-xl border border-white/15 px-4 py-2 text-sm font-semibold text-white transition-colors hover:border-white/30"
            >
              {collapsed ? "Edit profile" : "Collapse"}
            </button>
          ) : null}
          {isOwner && profiles.filter((entry) => entry.complete).length > 1 ? (
            <select
              value={selectedProfile}
              onChange={(event) => setSelectedProfile(event.target.value)}
              className="rounded-xl border border-white/15 bg-navy px-4 py-2.5 text-sm text-white outline-none focus:border-emerald"
            >
              {profiles
                .filter((entry) => entry.complete)
                .map((profile) => (
                  <option key={profile.profileKey} value={profile.profileKey}>
                    {profile.displayName} ✓
                  </option>
                ))}
            </select>
          ) : null}
        </div>
      </div>

      {creating ? (
        <form
          className="mt-5 min-w-0"
          onSubmit={(event) => {
            event.preventDefault();
            void saveNewDriver();
          }}
        >
          <div className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
            {(
              [
                ["displayName", "Driver name", "text", "e.g. John Smith"],
                ["email", "Email", "email", "driver@example.com"],
                ["mobile", "Mobile", "tel", "e.g. 07700 900123"],
                ["make", "Vehicle make", "text", "e.g. Skoda"],
                ["model", "Vehicle model", "text", "e.g. Superb"],
                ["colour", "Vehicle colour", "text", "e.g. Black"],
              ] as const
            ).map(([key, label, type, placeholder]) => (
              <label key={key} className="block min-w-0 text-sm text-white/70">
                {label}
                <input
                  type={type}
                  value={createForm[key]}
                  onChange={(event) =>
                    setCreateForm((current) => ({ ...current, [key]: event.target.value }))
                  }
                  className="mt-2 w-full min-w-0 max-w-full rounded-xl border border-white/15 bg-navy px-4 py-3 text-white outline-none focus:border-emerald"
                  placeholder={placeholder}
                  autoComplete="off"
                />
              </label>
            ))}
            <label className="block min-w-0 text-sm text-white/70">
              Registration
              <input
                type="text"
                value={createForm.registration}
                onChange={(event) =>
                  setCreateForm((current) => ({
                    ...current,
                    registration: event.target.value.toUpperCase(),
                  }))
                }
                className="mt-2 w-full min-w-0 max-w-full rounded-xl border border-white/15 bg-navy px-4 py-3 uppercase text-white outline-none focus:border-emerald"
                placeholder="e.g. AB12 CDE"
                autoComplete="off"
              />
            </label>
          </div>
          <div className="mt-5 flex flex-wrap gap-3">
            <button
              type="submit"
              disabled={saving}
              className="rounded-xl bg-emerald px-5 py-3 text-sm font-semibold text-navy transition-colors hover:bg-emerald/90 disabled:opacity-60"
            >
              {saving ? "Saving…" : "Save driver"}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={cancelAddDriver}
              className="rounded-xl border border-white/15 px-5 py-3 text-sm font-semibold text-white transition-colors hover:border-white/30 disabled:opacity-60"
            >
              Cancel
            </button>
          </div>
          {error ? (
            <p className="mt-4 rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-3 text-sm text-red-100">
              {error}
            </p>
          ) : null}
        </form>
      ) : null}

      {showEditor && (
        <>
          <div className="mt-5 grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
            <label className="block text-sm text-white/70">
              Name
              <input
                type="text"
                value={form.displayName}
                onChange={(event) =>
                  setForm((current) => ({ ...current, displayName: event.target.value }))
                }
                className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-4 py-3 text-white outline-none focus:border-emerald"
                placeholder="e.g. Driver name"
              />
            </label>
            <label className="block text-sm text-white/70">
              Email
              <input
                type="email"
                value={form.email}
                onChange={(event) =>
                  setForm((current) => ({ ...current, email: event.target.value }))
                }
                className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-4 py-3 text-white outline-none focus:border-emerald"
                placeholder="driver@example.com"
              />
            </label>
            <label className="block text-sm text-white/70">
              Mobile
              <input
                type="tel"
                value={form.mobile}
                onChange={(event) =>
                  setForm((current) => ({ ...current, mobile: event.target.value }))
                }
                className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-4 py-3 text-white outline-none focus:border-emerald"
                placeholder="e.g. 07700 900123"
              />
            </label>
            <label className="block text-sm text-white/70">
              Make
              <input
                type="text"
                value={form.make}
                onChange={(event) => setForm((current) => ({ ...current, make: event.target.value }))}
                className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-4 py-3 text-white outline-none focus:border-emerald"
                placeholder="e.g. Mercedes-Benz"
              />
            </label>
            <label className="block text-sm text-white/70">
              Model
              <input
                type="text"
                value={form.model}
                onChange={(event) =>
                  setForm((current) => ({ ...current, model: event.target.value }))
                }
                className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-4 py-3 text-white outline-none focus:border-emerald"
                placeholder="e.g. E-Class"
              />
            </label>
            <label className="block text-sm text-white/70">
              Colour
              <input
                type="text"
                value={form.colour}
                onChange={(event) =>
                  setForm((current) => ({ ...current, colour: event.target.value }))
                }
                className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-4 py-3 text-white outline-none focus:border-emerald"
                placeholder="e.g. Black"
              />
            </label>
            <label className="block text-sm text-white/70">
              Registration
              <input
                type="text"
                value={form.registration}
                onChange={(event) =>
                  setForm((current) => ({
                    ...current,
                    registration: event.target.value.toUpperCase(),
                  }))
                }
                className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-4 py-3 uppercase text-white outline-none focus:border-emerald"
                placeholder="e.g. ABC 1234"
              />
            </label>
          </div>

          <div className="mt-5 flex flex-wrap gap-3">
            <button
              type="button"
              disabled={saving || loading}
              onClick={() => void saveProfile()}
              className="rounded-xl bg-emerald px-5 py-3 text-sm font-semibold text-navy transition-colors hover:bg-emerald/90 disabled:opacity-60"
            >
              {saving ? "Saving…" : profileComplete ? "Update saved profile" : "Save profile"}
            </button>
          </div>

          {message && (
            <p className="mt-4 rounded-xl border border-emerald/30 bg-emerald/10 px-4 py-3 text-sm text-emerald-light">
              {message}
              {savedAt ? ` · Updated ${new Date(savedAt).toLocaleString("en-GB")}` : ""}
            </p>
          )}
          {error && (
            <p className="mt-4 rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-3 text-sm text-red-100">
              {error}
            </p>
          )}
        </>
      )}
    </section>
  );
}

/**
 * Opens the Name Board pre-filled with a booking's passenger name. Only provided
 * once the owner/driver key has been verified (null otherwise), so job cards
 * never show the button to a signed-out visitor.
 */
const NameBoardLauncherContext = createContext<((passengerName: string) => void) | null>(null);

function DriverJobCard({
  job,
  driverKey,
  activeToken,
  onSharingChange,
  onSessionChange,
  onRefunded,
  onUpdated,
  onAssignmentUpdated,
  onRefreshJob,
  refreshingJob = false,
  compactTracking = false,
  highlightPending = false,
  isOwner = false,
  availableDrivers = [],
  gpsStale = false,
  lastGpsAt = null,
}: {
  job: DriverJob;
  driverKey: string;
  activeToken: string | null;
  onSharingChange: (token: string | null) => void;
  onSessionChange: (token: string, sessionToken: string | null) => void;
  onRefunded: (token: string, refundAmount?: string) => void;
  onUpdated: (job: DriverJob) => void;
  onAssignmentUpdated: (job: DriverJob) => void;
  onRefreshJob?: () => void;
  refreshingJob?: boolean;
  compactTracking?: boolean;
  highlightPending?: boolean;
  isOwner?: boolean;
  availableDrivers?: string[];
  gpsStale?: boolean;
  lastGpsAt?: number | null;
}) {
  const [emailCustomerOpen, setEmailCustomerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  /** Assigned driver tapped Complete job: ask whether the customer tipped in person. */
  const [askTip, setAskTip] = useState(false);
  /** Personal "on my way" WhatsApp link: opened automatically once, kept as a button if WhatsApp did not open. */
  const [onWayWhatsAppHref, setOnWayWhatsAppHref] = useState<string | null>(null);
  const onWayOpenedForRef = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refundConfirmOpen, setRefundConfirmOpen] = useState(false);
  const [refundBusy, setRefundBusy] = useState(false);
  const [refundMessage, setRefundMessage] = useState<string | null>(null);
  const [refundBooking, setRefundBooking] = useState<OwnerPaidBookingSummary | null>(null);
  const [externalRefundConfirmOpen, setExternalRefundConfirmOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [editBusy, setEditBusy] = useState(false);
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [evidenceBusy, setEvidenceBusy] = useState(false);
  const [evidence, setEvidence] = useState<JourneyEvidencePack | null>(null);
  const [editMessage, setEditMessage] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({
    tripDate: job.tripDate,
    tripTime: job.tripTime,
    pickupLabel: job.pickupLabel,
    dropoffLabel: job.dropoffLabel,
    customerMobile: job.customerMobile,
    flightNumber: job.flightNumber ?? "",
  });
  const [assignBusy, setAssignBusy] = useState(false);
  const [assignFormOpen, setAssignFormOpen] = useState(false);
  const [assignMessage, setAssignMessage] = useState<string | null>(null);
  const [assignProfiles, setAssignProfiles] = useState<DriverVehicleProfile[]>([]);
  const [assignProfileKey, setAssignProfileKey] = useState("");
  const [assignForm, setAssignForm] = useState({
    driverFirstName: "",
    driverEmail: "",
    driverMobile: "",
    driverCarMake: "",
    driverCarModel: "",
    driverCarColour: "",
    driverReg: "",
    driverPayAmount: "",
  });
  const [assignmentBusy, setAssignmentBusy] = useState(false);
  const [cashBusy, setCashBusy] = useState(false);
  const [cashMessage, setCashMessage] = useState<string | null>(null);
  const [recordedRoute, setRecordedRoute] = useState<MapRoutePoint[]>([]);
  const isActive = activeToken === job.token;
  const mapMarkers = jobMapMarkers(job, { isActiveDriver: isActive, isOwner });
  const isDemoKey = driverKey === DEMO_DRIVER_KEY || driverKey === DEMO_OWNER_KEY;
  const isDemoDriver = driverKey === DEMO_DRIVER_KEY;
  const isRefunded = isOperationallyCancelled(job.bookingStatus);
  const assignmentStatus = job.assignmentStatus ?? "unassigned";
  const paidFromLabel = Number(String(job.amountPaidLabel ?? "").replace(/[^\d.]/g, "")) || 0;
  const canMarkExternal =
    isOwner &&
    Boolean(job.paymentReference?.trim()) &&
    !isDemoKey &&
    canMarkExternalRefund({
      status: job.bookingStatus,
      amountPaid: paidFromLabel > 0 ? paidFromLabel : 1,
      amountRefunded: isRefunded && job.bookingStatus === "refunded" ? paidFromLabel || 1 : 0,
    });
  const isPendingForDriver = !isOwner && assignmentStatus === "pending";
  const isAcceptedAssignment = assignmentStatus === "accepted";
  const openNameBoard = useContext(NameBoardLauncherContext);
  const isAssigned =
    assignmentStatus === "pending" || assignmentStatus === "accepted" || assignmentStatus === "declined";
  const canIssueRefund =
    isOwner && Boolean(job.paymentReference?.trim()) && !isRefunded;
  const canRefund = canIssueRefund && !isDemoKey;
  const showDemoRefund = canIssueRefund && isDemoKey;
  const canEdit = isOwner && !isRefunded;
  const canShare =
    !isRefunded &&
    (isOwner || isAcceptedAssignment) &&
    !compactTracking &&
    (job.trackingWindow.open || job.sharingActive);
  const trackingAvailable = !compactTracking && job.trackingWindow.open && !isRefunded;
  const driverSharingLive = Boolean(job.sharingActive && job.driver);
  const showRecordedRoute = isOwner && (job.driverLocationPointCount ?? 0) > 0;
  const showMap =
    mapMarkers.length > 0 || (showRecordedRoute && recordedRoute.length > 0);
  const journeyStatus = job.journeyStatus ?? (job.sharingActive ? "tracking" : "idle");
  const journeyLabel = job.journeyStatusLabel ?? (job.sharingActive ? "Driver on the way" : "Driver preparing");
  // Customer update actions must not wait for the GPS tracking window.
  const canOperateJourney =
    !isRefunded &&
    (isOwner || isAcceptedAssignment) &&
    journeyStatus !== "completed";
  const allowedActions: JourneyAction[] = (() => {
    if (!isOwner) {
      const actions = sequentialDriverJourneyActions(journeyStatus, {
        customerCollectedStep: Boolean(job.customerCollectedStep),
      });
      return SERVICE_FLAGS.liveDriverTracking && job.sharingActive ? [...actions, "stop_tracking" as JourneyAction] : actions;
    }
    const raw =
      job.allowedJourneyActions ??
      (journeyStatus === "idle" || journeyStatus === "stopped"
        ? (["start_tracking", "arrived_pickup", "complete_journey"] as JourneyAction[])
        : journeyStatus === "tracking"
          ? (["arrived_pickup", "complete_journey"] as JourneyAction[])
          : journeyStatus === "arrived_pickup"
            ? (["start_journey", "complete_journey"] as JourneyAction[])
            : journeyStatus === "en_route"
              ? (["arrived_destination", "complete_journey"] as JourneyAction[])
              : journeyStatus === "arrived_destination"
                ? (["complete_journey"] as JourneyAction[])
                : []);
    return SERVICE_FLAGS.liveDriverTracking ? raw : raw.filter((action) => action !== "stop_tracking");
  })();

  useEffect(() => {
    if (!showRecordedRoute) {
      setRecordedRoute([]);
      return;
    }

    let cancelled = false;

    void fetchDriverLocationHistory(driverKey, job.token)
      .then((result) => {
        if (cancelled) {
          return;
        }

        setRecordedRoute(result.points.map((point) => ({ lat: point.lat, lng: point.lng })));
      })
      .catch(() => {
        if (!cancelled) {
          setRecordedRoute([]);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [driverKey, job.token, job.driverLocationPointCount, showRecordedRoute]);

  useEffect(() => {
    if (!isOwner || !assignFormOpen) {
      return;
    }

    let cancelled = false;
    void fetchDriverVehicleProfiles(driverKey)
      .then(async (summaries) => {
        if (cancelled) {
          return;
        }
        const loaded: DriverVehicleProfile[] = [];
        for (const summary of summaries) {
          try {
            const profile = await fetchDriverVehicle(driverKey, summary.profileKey);
            if (profile) {
              loaded.push(profile);
            }
          } catch {
            /* skip incomplete fetch */
          }
        }
        if (cancelled) {
          return;
        }
        setAssignProfiles(loaded);
        const complete = loaded.filter(driverProfileComplete);
        if (!assignProfileKey && complete.length > 0) {
          setAssignProfileKey(complete[0]!.profileKey);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setAssignProfiles([]);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isOwner, assignFormOpen, driverKey, assignProfileKey]);

  useEffect(() => {
    if (!isOwner || !assignFormOpen || !assignProfileKey) {
      return;
    }

    let cancelled = false;
    void fetchDriverVehicle(driverKey, assignProfileKey)
      .then((profile) => {
        if (cancelled || !profile) {
          return;
        }
        setAssignForm((prev) => ({
          ...prev,
          driverFirstName: profile.displayName || prev.driverFirstName,
          driverEmail: profile.email || prev.driverEmail,
          driverMobile: profile.mobile || prev.driverMobile,
          driverCarMake: profile.make || prev.driverCarMake,
          driverCarModel: profile.model || prev.driverCarModel,
          driverCarColour: profile.colour || prev.driverCarColour,
          driverReg: profile.registration || prev.driverReg,
        }));
      })
      .catch(() => {
        /* keep manual values */
      });

    return () => {
      cancelled = true;
    };
  }, [isOwner, assignFormOpen, driverKey, assignProfileKey]);

  const openAssignForm = () => {
    setAssignMessage(null);
    setError(null);
    setAssignForm((prev) => ({
      ...prev,
      driverFirstName: prev.driverFirstName || job.assignedDriverName || availableDrivers[0] || "",
    }));
    setAssignFormOpen(true);
  };

  const toggleSharing = async () => {
    setBusy(true);
    setError(null);

    try {
      if (isActive) {
        await setDriverSharing(driverKey, job.token, false);
        onSharingChange(null);
        onSessionChange(job.token, null);
      } else {
        if (activeToken) {
          await setDriverSharing(driverKey, activeToken, false);
          onSessionChange(activeToken, null);
        }
        await setDriverSharing(driverKey, job.token, true);
        onSharingChange(job.token);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update sharing");
    } finally {
      setBusy(false);
    }
  };

  const runJourneyAction = async (action: JourneyAction, options?: { customerTipped?: boolean }) => {
    // Assigned drivers: Complete job first asks about a tip, so customers who didn't
    // tip in person get the optional tip link on WhatsApp (sent from the business number).
    if (!isOwner && action === "complete_journey" && options?.customerTipped === undefined) {
      setAskTip(true);
      return;
    }
    setAskTip(false);
    setBusy(true);
    setError(null);
    try {
      if (action === "start_tracking" && activeToken && activeToken !== job.token) {
        try {
          await postJourneyAction(driverKey, activeToken, "stop_tracking");
        } catch {
          /* previous job may already be stopped */
        }
        onSessionChange(activeToken, null);
      }

      const result = await postJourneyAction(
        driverKey,
        job.token,
        action,
        options?.customerTipped === undefined ? undefined : { customerTipped: options.customerTipped },
      );
      const nextJob: DriverJob = {
        ...job,
        journeyStatus: result.journeyStatus,
        journeyStatusLabel: result.journeyStatusLabel,
        allowedJourneyActions: result.allowedActions,
        sharingActive: result.sharingActive,
        trackingStartedAt: result.trackingStartedAt ?? job.trackingStartedAt,
        arrivedPickupAt: result.arrivedPickupAt ?? job.arrivedPickupAt,
        journeyStartedAt: result.journeyStartedAt ?? job.journeyStartedAt,
        arrivedDestinationAt: result.arrivedDestinationAt ?? job.arrivedDestinationAt,
        journeyCompletedAt: result.journeyCompletedAt ?? job.journeyCompletedAt,
        trackUrl: result.trackUrl || job.trackUrl,
        driver: result.sharingActive ? job.driver : null,
      };
      onUpdated(nextJob);

      // Guest Wi-Fi (owner switch, off by default; owner's own jobs only): Customer collected is now
      // saved on the server, so it is safe to hand over to the Shortcuts app. Opening the URL only
      // asks iOS to run the owner's "Taxi WiFi" shortcut — the website cannot switch the hotspot.
      if (action === "start_journey" && job.hotspotShortcutUrl?.startsWith("shortcuts://")) {
        try {
          window.location.href = job.hotspotShortcutUrl;
        } catch {
          /* Shortcuts unavailable (not an iPhone): the status update already succeeded. */
        }
      }

      // WhatsApp click-to-chat after recording arrival (manual Send). Keep Resend/email as-is.
      // Voice follows the authenticated session: portal drivers use first person; the owner stays company voice.
      const whatsappRole = isDriverPortalSessionToken(driverKey) ? "driver" : "owner";
      // Assigned drivers never open WhatsApp: the customer is emailed instead.
      if (isOwner && action === "arrived_pickup" && !SERVICE_FLAGS.liveDriverTracking) {
        const mobile = job.customerMobile?.trim() || "";
        if (mobile) {
          // Return-leg jobs already store the leg's pickup on pickupLabel.
          const message =
            result.customerWhatsAppMessage?.trim() ||
            buildArrivedPickupWhatsAppMessage({
              customerName: job.customerName,
              isAirportPickup:
                Boolean(job.isAirportPickup) || isAirportPickupLabel(job.pickupLabel || ""),
              pickupLabel: job.pickupLabel,
              airportCode: job.airportCode,
              airportAccessOption: job.airportAccessOption,
              dublinArrivalTerminal: job.dublinArrivalTerminal,
              authenticatedRole: whatsappRole,
            });
          const href = buildArrivedPickupWhatsAppLink(mobile, message);
          const opened = window.open(href, "_blank", "noopener,noreferrer");
          if (!opened) {
            window.location.assign(href);
          }
        }
      }

      // Driver on the way: open the customer's WhatsApp with a personal prefilled message (owner-driver
      // and assigned drivers alike). The driver sends it themselves, then may share WhatsApp Live Location.
      // The status update and the automated email / WhatsApp have already been handled server-side, so a
      // WhatsApp that fails to open never interrupts them; a button below lets the driver open it again.
      if (action === "start_tracking" && !SERVICE_FLAGS.liveDriverTracking) {
        const mobile = job.customerMobile?.trim() || "";
        const message = result.customerWhatsAppMessage?.trim();
        if (mobile && message) {
          const href = buildArrivedPickupWhatsAppLink(mobile, message);
          setOnWayWhatsAppHref(href);
          if (onWayOpenedForRef.current !== job.token) {
            onWayOpenedForRef.current = job.token;
            try {
              window.open(href, "_blank", "noopener,noreferrer");
            } catch {
              /* the fallback button below stays available */
            }
          }
        }
      }

      if (result.sharingActive) {
        onSharingChange(job.token);
        if (result.trackingSession?.sessionToken) {
          onSessionChange(job.token, result.trackingSession.sessionToken);
        }
      } else {
        onSharingChange(null);
        onSessionChange(job.token, null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update journey");
    } finally {
      setBusy(false);
    }
  };

  const openJourneyEvidence = async () => {
    if (!isOwner) {
      return;
    }
    setEvidenceBusy(true);
    setError(null);
    try {
      const result = await fetchJourneyEvidence(driverKey, {
        token: job.token,
        paymentReference: job.paymentReference,
      });
      setEvidence(result.evidence);
      setEvidenceOpen(true);
      if (result.evidence.points.length > 0) {
        setRecordedRoute(result.evidence.points.map((point) => ({ lat: point.lat, lng: point.lng })));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load journey record");
    } finally {
      setEvidenceBusy(false);
    }
  };

  const assignToDriver = async () => {
    const driverFirstName = assignForm.driverFirstName.trim();
    const driverEmail = assignForm.driverEmail.trim();
    const driverMobile = assignForm.driverMobile.trim();
    const driverPayAmount = assignForm.driverPayAmount.trim();

    if (!driverFirstName) {
      setError("Enter the driver’s first name");
      return;
    }
    if (!driverEmail || !driverEmail.includes("@")) {
      setError("Enter a valid driver email");
      return;
    }
    if (!driverMobile) {
      setError("Enter the driver’s mobile number");
      return;
    }
    if (!driverPayAmount) {
      setError("Enter how much you are paying the driver for this journey");
      return;
    }
    if (
      !assignForm.driverCarMake.trim() ||
      !assignForm.driverCarModel.trim() ||
      !assignForm.driverCarColour.trim() ||
      !assignForm.driverReg.trim()
    ) {
      setError("Select a complete saved driver profile (vehicle details required)");
      return;
    }

    setAssignBusy(true);
    setError(null);
    setAssignMessage(null);

    try {
      const result = await assignJobToDriver(driverKey, job.token, {
        driverFirstName,
        driverEmail,
        driverMobile,
        driverCarMake: assignForm.driverCarMake,
        driverCarModel: assignForm.driverCarModel,
        driverCarColour: assignForm.driverCarColour,
        driverReg: assignForm.driverReg,
        driverPayAmount,
        driverProfileKey: assignProfileKey,
      });
      onAssignmentUpdated({
        ...result.job,
        assignedDriverName: driverFirstName,
        assignedDriverMobile: driverMobile,
        assignedDriverCarMake: assignForm.driverCarMake.trim() || result.job.assignedDriverCarMake,
        assignedDriverCarModel: assignForm.driverCarModel.trim() || result.job.assignedDriverCarModel,
        assignedDriverCarColour:
          assignForm.driverCarColour.trim() || result.job.assignedDriverCarColour,
        assignedDriverReg: assignForm.driverReg.trim() || result.job.assignedDriverReg,
        driverPayAmount,
      });
      setAssignMessage(
        result.emailed === false
          ? "Driver assigned. Email may not have been sent — check worker email settings."
          : `Assignment emailed to ${driverEmail}. A copy was sent to you. Waiting for them to confirm.`,
      );
      setAssignFormOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not assign job");
    } finally {
      setAssignBusy(false);
    }
  };

  const deassignFromDriver = async () => {
    setAssignBusy(true);
    setError(null);

    try {
      const result = await deassignJob(driverKey, job.token);
      onAssignmentUpdated(result.job);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not deassign job");
    } finally {
      setAssignBusy(false);
    }
  };

  const respondToAssignment = async (action: "accept" | "decline") => {
    setAssignmentBusy(true);
    setError(null);

    try {
      const result = await respondToJobAssignment(driverKey, job.token, action);
      onAssignmentUpdated(result.job);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update assignment");
    } finally {
      setAssignmentBusy(false);
    }
  };

  const startRefund = async () => {
    const paymentReference = job.paymentReference?.trim();
    if (!paymentReference) {
      setRefundMessage("This job has no payment reference.");
      return;
    }
    setRefundMessage(null);
    setRefundBusy(true);
    try {
      const booking = await fetchOwnerPaidBooking(driverKey, paymentReference);
      if (!booking) {
        setRefundMessage(`No paid booking found for ${paymentReference}.`);
        return;
      }
      setRefundBooking(booking);
      setRefundConfirmOpen(true);
    } catch (err) {
      setRefundMessage(err instanceof Error ? err.message : "Could not load booking for refund.");
    } finally {
      setRefundBusy(false);
    }
  };

  const cancelRefund = () => {
    setRefundConfirmOpen(false);
    setRefundBooking(null);
    setRefundMessage(null);
  };

  const handleJourneyRefundSuccess = (
    result: RefundIssueResponse,
    booking: OwnerPaidBookingSummary,
  ) => {
    setRefundConfirmOpen(false);
    setRefundBooking(null);
    const bits = [
      result.alreadyProcessed
        ? "Already processed"
        : result.alreadyRefunded
          ? "Already fully refunded"
          : result.sumUpRefunded
            ? refundSentLabel(result).replace(/^r/, "R")
            : "Action completed",
      result.cancelBooking ? "booking cancelled" : "booking remains active",
    ];
    setRefundMessage(`${booking.paymentReference}: ${bits.join(" · ")}.`);
    onRefunded(job.token, result.refundAmount);
  };

  const openEdit = () => {
    setEditForm({
      tripDate: job.tripDate,
      tripTime: job.tripTime,
      pickupLabel: job.pickupLabel,
      dropoffLabel: job.dropoffLabel,
      customerMobile: job.customerMobile,
      flightNumber: job.flightNumber ?? "",
    });
    setEditMessage(null);
    setEditOpen(true);
  };

  const saveEdit = async () => {
    setEditBusy(true);
    setEditMessage(null);
    setError(null);

    try {
      const result = await updateDriverBooking(driverKey, {
        token: job.token,
        tripDate: editForm.tripDate,
        tripTime: editForm.tripTime,
        pickupLabel: editForm.pickupLabel,
        dropoffLabel: editForm.dropoffLabel,
        ...(isOwner ? { customerMobile: editForm.customerMobile } : {}),
        flightNumber: editForm.flightNumber,
      });

      onUpdated(result.job);
      setEditOpen(false);
      setEditMessage("Booking updated.");
    } catch (err) {
      setEditMessage(err instanceof Error ? err.message : "Could not update booking");
    } finally {
      setEditBusy(false);
    }
  };

  const confirmExternalRefund = async () => {
    const paymentReference = job.paymentReference?.trim();
    if (!paymentReference) {
      setRefundMessage("This job has no payment reference.");
      return;
    }

    setRefundBusy(true);
    setRefundMessage(null);

    try {
      if (isActive) {
        await setDriverSharing(driverKey, job.token, false);
        onSharingChange(null);
      }

      const result = await markBookingRefundedExternally({
        ownerKey: driverKey,
        confirmOwnerKey: driverKey,
        paymentReference,
        trackingToken: job.token,
      });

      if (!result.ok) {
        setRefundMessage(result.error ?? "Could not mark booking as refunded.");
        return;
      }

      setExternalRefundConfirmOpen(false);
      setRefundConfirmOpen(false);
      setRefundMessage(
        result.alreadyProcessed || result.alreadyRefunded
          ? "Already closed as refunded."
          : "Marked as refunded externally — no SumUp call, no refund email. Journey closed.",
      );
      onRefunded(job.token, result.refundAmount);
    } catch (err) {
      setRefundMessage(
        err instanceof Error ? err.message : "Could not mark booking as refunded.",
      );
    } finally {
      setRefundBusy(false);
    }
  };

  return (
    <article
      id={`owner-job-${job.token}`}
      className={`rounded-2xl border p-6 ${
        isRefunded
          ? "border-red-400/20 bg-red-500/[0.04] opacity-90"
          : highlightPending
            ? "border-amber-400/35 bg-amber-500/[0.05] shadow-[0_0_0_1px_rgba(251,191,36,0.08)]"
            : "border-white/10 bg-white/[0.03]"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-bold text-white">{job.customerName}</h2>
          <p className="mt-1 text-sm text-white/60">
            {job.pickupDisplay} · {job.pickupLabel}
          </p>
          <p className="mt-1 text-sm text-white/60">To {job.dropoffLabel}</p>
          {job.isAirportPickup && job.flightNumber && (
            <p className="mt-2 text-sm font-semibold text-emerald">
              Flight {job.flightNumber}
              {job.airportCode ? ` · ${job.airportCode}` : ""}
            </p>
          )}
          {job.airportAccessOption === "meet-greet" ? (
            <p className="mt-2 text-sm font-semibold text-amber-100" data-driver-meet-greet>
              Meet &amp; Greet — enter the terminal arrivals area with a personalised name board
              and assist with luggage.
            </p>
          ) : null}
          {openNameBoard &&
          job.isAirportPickup &&
          !isRefunded &&
          !isPendingForDriver &&
          job.customerName?.trim() ? (
            <button
              type="button"
              onClick={() => openNameBoard(job.customerName)}
              className="mt-3 inline-flex min-h-11 items-center rounded-xl border border-emerald/40 bg-emerald/10 px-4 text-sm font-semibold text-white"
              data-open-name-board
            >
              Show name board
            </button>
          ) : null}
          {(isOwner || isAcceptedAssignment) && job.customerMobile && (
            <p className="mt-2 text-sm text-emerald">{job.customerMobile}</p>
          )}
          {!isOwner && isPendingForDriver ? (
            <p className="mt-2 text-xs text-white/45">
              Customer mobile is shown after you accept this job.
            </p>
          ) : null}
          {!isOwner ? (
            <DriverPayPanel job={job} isOwner={false} ownerKey={driverKey} onUpdated={onUpdated} />
          ) : null}
          {!isOwner && (job.passengers != null || job.suitcases != null) && (
            <p className="mt-2 text-sm text-white/70">
              Passengers: {job.passengers ?? "—"} · Suitcases: {job.suitcases ?? "—"}
            </p>
          )}
          {!isOwner && job.bookedVehicle ? (
            <p className="mt-1 text-sm text-white/70">Vehicle booked: {job.bookedVehicle}</p>
          ) : null}
          {!isOwner && job.childSeats ? (
            <p className="mt-1 text-sm text-white/70">Child seats: {job.childSeats}</p>
          ) : null}
          {!isOwner && job.notes ? (
            <p className="mt-1 text-sm text-white/70">Notes: {job.notes}</p>
          ) : null}
          {!isOwner && (job.pickupLabel || job.dropoffLabel) ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {job.pickupLabel ? (
                <a
                  href={googleMapsNavigateUrl(job.pickupLabel)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded-lg border border-white/15 px-3 py-2 text-xs font-semibold text-white"
                >
                  Navigate to pickup
                </a>
              ) : null}
              {job.dropoffLabel ? (
                <a
                  href={googleMapsNavigateUrl(job.dropoffLabel)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded-lg border border-white/15 px-3 py-2 text-xs font-semibold text-white"
                >
                  Navigate to destination
                </a>
              ) : null}
            </div>
          ) : null}
          {isOwner ? (
            <DriverPayPanel job={job} isOwner ownerKey={driverKey} onUpdated={onUpdated} />
          ) : null}
          {isOwner && job.amountPaidLabel && (
            <p className="mt-1 text-sm text-white/70">Paid: {job.amountPaidLabel}</p>
          )}
          {job.paymentMethod === "DEPOSIT_CASH" ? (
            <div className="mt-2 rounded-xl border border-amber-400/30 bg-amber-500/10 px-3 py-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-amber-100">
                {job.cashCollected ? "Cash collected" : "CASH TO COLLECT"}
              </p>
              <p className="mt-1 text-sm text-white/85">
                {remainingCashDueGbp(job) > 0
                  ? `${formatGbpAmount(remainingCashDueGbp(job))} cash due on the day`
                  : job.cashCollected
                    ? "Cash collected"
                    : "No cash remaining"}
              </p>
              {isOwner && job.paymentReference ? (
                <button
                  type="button"
                  disabled={cashBusy}
                  onClick={() => {
                    void (async () => {
                      setCashBusy(true);
                      setCashMessage(null);
                      try {
                        await markPaidBookingCashCollected(
                          { ownerKey: driverKey },
                          job.paymentReference!,
                          job.cashCollected !== true,
                        );
                        setCashMessage(
                          job.cashCollected ? "Cleared cash collected." : "Marked cash collected.",
                        );
                        onRefreshJob?.();
                      } catch (err) {
                        setCashMessage(
                          err instanceof Error ? err.message : "Could not update cash collected",
                        );
                      } finally {
                        setCashBusy(false);
                      }
                    })();
                  }}
                  className="mt-2 min-h-10 rounded-lg bg-emerald px-3 py-1.5 text-xs font-bold text-navy disabled:opacity-60"
                >
                  {cashBusy
                    ? "Saving…"
                    : job.cashCollected
                      ? "Undo cash collected"
                      : "Mark cash collected"}
                </button>
              ) : null}
              {cashMessage ? (
                <p className="mt-1 text-xs text-white/70">{cashMessage}</p>
              ) : null}
            </div>
          ) : null}
          {isOwner && isRefunded && (job.refundAmountLabel || job.amountPaidLabel) && (
            <p className="mt-1 text-sm font-semibold text-red-200">
              Refunded: {job.refundAmountLabel ?? job.amountPaidLabel}
            </p>
          )}
          {isOwner && (job.paymentReference || job.bookingReference) && (
            <p className="mt-1 text-xs text-white/40">
              Ref: {job.paymentReference ?? job.bookingReference}
            </p>
          )}
          {!isOwner && job.bookingReference && (
            <p className="mt-1 text-xs text-white/40">Ref: {job.bookingReference}</p>
          )}
          <p className="mt-2 text-sm font-semibold text-emerald">
            Journey: {journeyLabel}
            {SERVICE_FLAGS.liveDriverTracking && job.sharingActive ? driverSharingLive ? " · GPS live" : " · Waiting for GPS" : ""}
          </p>
          {SERVICE_FLAGS.liveDriverTracking && isActive && gpsStale && (
            <p className="mt-2 rounded-lg border border-amber-400/40 bg-amber-500/15 px-3 py-2 text-sm text-amber-100">
              Location has not updated for 2 minutes — reopen this page and keep it open while
              driving. iPhone may pause GPS when Safari is locked or in the background.
            </p>
          )}
          {SERVICE_FLAGS.liveDriverTracking && isActive && lastGpsAt && !gpsStale && (
            <p className="mt-1 text-xs text-white/45">
              Last GPS update {Math.max(1, Math.round((Date.now() - lastGpsAt) / 1000))}s ago
            </p>
          )}
          {SERVICE_FLAGS.liveDriverTracking &&
            isOwner &&
            job.sharingActive &&
            job.activeDriverName && (
            <p className="mt-2 text-sm font-semibold text-emerald">
              {job.activeDriverName} is sharing live location
            </p>
          )}
          {!isRefunded && !isOwner && !isPendingForDriver && (
            <p className="mt-2 text-sm text-white/55">{assignmentSummary(job)}</p>
          )}
          {SERVICE_FLAGS.liveDriverTracking &&
            isOwner &&
            (job.driverLocationPointCount ?? 0) > 0 && (
            <p className="mt-2 text-xs text-white/50">
              {job.driverLocationPointCount} GPS points recorded for journey evidence
            </p>
          )}
        </div>
        {isRefunded ? (
          <span className="rounded-full bg-red-500/15 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-red-200">
            Refunded · Job cancelled
          </span>
        ) : (
          <div className="flex flex-col items-end gap-2">
            {!isOwner && isPendingForDriver && (
              <span className="rounded-full bg-amber-500/15 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-amber-200">
                Action required
              </span>
            )}
            {job.journeyLeg === "return" ? (
              <span className="rounded-full border border-sky-400/30 bg-sky-500/10 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-sky-100">
                Return journey
              </span>
            ) : job.journeyLeg === "outbound" ? (
              <span className="rounded-full border border-white/15 bg-white/5 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-white/60">
                Outbound
              </span>
            ) : null}
            <span
              className={`rounded-full px-3 py-1 text-xs font-semibold uppercase tracking-wider ${assignmentBadgeClass(job.assignmentStatus)}`}
            >
              {assignmentSummary(job)}
            </span>
            <span
              className={`rounded-full px-3 py-1 text-xs font-semibold uppercase tracking-wider ${
                job.trackingWindow.open ? "bg-emerald/15 text-emerald" : "bg-white/10 text-white/50"
              }`}
            >
              {job.sharingActive && job.activeDriverName
                ? `${job.activeDriverName} live`
                : job.trackingWindow.open
                  ? "Window open"
                  : compactTracking
                    ? "Upcoming"
                    : "Not yet open"}
            </span>
          </div>
        )}
      </div>

      {isPendingForDriver && (
        <div className="mt-4 flex flex-wrap gap-3">
          <button
            type="button"
            disabled={assignmentBusy}
            onClick={() => void respondToAssignment("accept")}
            className="rounded-xl bg-emerald px-5 py-3 text-sm font-bold text-navy transition-colors hover:bg-emerald/90 disabled:opacity-60"
          >
            {assignmentBusy ? "Saving…" : "Accept job"}
          </button>
          <button
            type="button"
            disabled={assignmentBusy}
            onClick={() => void respondToAssignment("decline")}
            className="rounded-xl border border-red-400/30 bg-red-500/10 px-5 py-3 text-sm font-semibold text-red-200 transition-colors hover:bg-red-500/20 disabled:opacity-60"
          >
            Decline
          </button>
        </div>
      )}

      <DriverFlightPanel job={job} onRefresh={onRefreshJob} refreshing={refreshingJob} />

      {isOwner && !isRefunded && assignFormOpen ? (
        <div className="mt-5 space-y-3 rounded-xl border border-emerald/30 bg-emerald/5 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-sm font-semibold text-white">
                {assignmentStatus === "pending" || assignmentStatus === "accepted"
                  ? "Reassign driver"
                  : "Assign driver"}
              </p>
              <p className="mt-1 text-xs text-white/55">
                Choose a saved complete driver profile, then enter only the amount you are paying
                them for this journey — not what the customer paid. Incomplete profiles cannot be
                assigned.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setAssignFormOpen(false)}
              className="rounded-xl border border-white/15 px-3 py-1.5 text-xs font-semibold text-white/70 transition-colors hover:border-white/30"
            >
              Close
            </button>
          </div>
          <label className="block text-xs text-white/50">
            Saved driver profile
            <select
              value={assignProfileKey}
              onChange={(event) => setAssignProfileKey(event.target.value)}
              className="mt-1 w-full rounded-xl border border-white/15 bg-navy px-3 py-2 text-sm text-white outline-none focus:border-emerald"
            >
              <option value="">Select a driver…</option>
              {assignProfiles.map((profile) => {
                const complete = driverProfileComplete(profile);
                return (
                  <option key={profile.profileKey} value={profile.profileKey} disabled={!complete}>
                    {profile.displayName}
                    {complete ? "" : " (incomplete — finish in driver profiles)"}
                  </option>
                );
              })}
            </select>
          </label>
          {assignForm.driverFirstName ? (
            <div className="rounded-xl border border-white/10 bg-navy/40 px-3 py-3 text-sm text-white/75">
              <p>
                <span className="text-white/45">Driver:</span> {assignForm.driverFirstName}
              </p>
              <p className="mt-1">
                <span className="text-white/45">Email:</span> {assignForm.driverEmail || "—"}
              </p>
              <p className="mt-1">
                <span className="text-white/45">Mobile:</span> {assignForm.driverMobile || "—"}
              </p>
              <p className="mt-1">
                <span className="text-white/45">Vehicle:</span>{" "}
                {[assignForm.driverCarColour, assignForm.driverCarMake, assignForm.driverCarModel]
                  .filter(Boolean)
                  .join(" ") || "—"}
              </p>
              <p className="mt-1">
                <span className="text-white/45">Registration:</span>{" "}
                {assignForm.driverReg || "—"}
              </p>
            </div>
          ) : null}
          <label className="block text-xs text-white/50">
            Amount I am paying this driver
            <input
              value={assignForm.driverPayAmount}
              onChange={(event) =>
                setAssignForm((prev) => ({ ...prev, driverPayAmount: event.target.value }))
              }
              placeholder="45 or 45.50"
              className="mt-1 w-full rounded-xl border border-white/15 bg-navy px-3 py-2 text-sm text-white outline-none focus:border-emerald"
            />
          </label>
          <button
            type="button"
            disabled={assignBusy || !assignProfileKey || !assignForm.driverPayAmount.trim()}
            onClick={() => void assignToDriver()}
            className="rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy transition-colors hover:bg-emerald/90 disabled:opacity-60"
          >
            {assignBusy
              ? "Sending…"
              : assignmentStatus === "pending" || assignmentStatus === "accepted"
                ? "Email reassignment to driver"
                : "Email driver to confirm job"}
          </button>
        </div>
      ) : null}

      <div className="mt-5 flex flex-wrap gap-3">
        {isOwner && !isRefunded && (
          <>
            <button
              type="button"
              disabled={assignBusy}
              onClick={() => (assignFormOpen ? setAssignFormOpen(false) : openAssignForm())}
              className="rounded-xl bg-emerald px-4 py-2.5 text-sm font-semibold text-navy transition-colors hover:bg-emerald/90 disabled:opacity-60"
            >
              {assignmentStatus === "pending" || assignmentStatus === "accepted"
                ? "Reassign job"
                : "Assign job"}
            </button>
            {job.paymentReference?.trim() ? (
              <button
                type="button"
                onClick={() => setEmailCustomerOpen(true)}
                className="rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:border-white/30"
              >
                Email customer
              </button>
            ) : null}
            {emailCustomerOpen && job.paymentReference?.trim() ? (
              <OwnerEmailCustomerModal
                ownerKey={driverKey}
                paymentReference={job.paymentReference.trim()}
                onClose={() => setEmailCustomerOpen(false)}
              />
            ) : null}
            {isAssigned && (
              <button
                type="button"
                disabled={assignBusy}
                onClick={() => void deassignFromDriver()}
                className="rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:border-white/30 disabled:opacity-60"
              >
                {assignBusy ? "Removing…" : "Deassign"}
              </button>
            )}
          </>
        )}

        {!isOwner && isAcceptedAssignment && job.customerMobile ? (
          <>
            <a
              href={customerTelHref(job.customerMobile)}
              className="rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white"
            >
              Call customer
            </a>
          </>
        ) : null}

        {canOperateJourney && (
          <div className="flex w-full flex-wrap gap-2 sm:w-auto">
            {allowedActions.map((action) => {
              const isArrivedCta = action === "arrived_pickup";
              const primary =
                action === "start_tracking" ||
                action === "arrived_pickup" ||
                action === "start_journey" ||
                action === "arrived_destination" ||
                action === "complete_journey";
              const danger = action === "stop_tracking";
              return (
                <button
                  key={action}
                  type="button"
                  disabled={busy}
                  onClick={() => void runJourneyAction(action)}
                  className={`flex-1 rounded-xl px-4 py-3 font-semibold transition-colors disabled:opacity-60 sm:flex-none ${
                    isArrivedCta
                      ? "min-h-12 text-base font-bold bg-emerald text-navy hover:bg-emerald/90"
                      : danger
                        ? "min-h-11 text-sm bg-red-500/20 text-red-200 hover:bg-red-500/30"
                        : primary
                          ? "min-h-11 text-sm bg-emerald text-navy hover:bg-emerald/90"
                          : "min-h-11 text-sm border border-white/15 text-white hover:border-white/30"
                  }`}
                >
                  {busy ? "Updating…" : !isOwner && action === "complete_journey" ? "Complete job" : JOURNEY_ACTION_LABELS[action]}
                </button>
              );
            })}
            {onWayWhatsAppHref && (job.journeyStatus === "tracking" || job.journeyStatus === "idle") ? (
              <a
                href={onWayWhatsAppHref}
                target="_blank"
                rel="noopener noreferrer"
                data-on-way-whatsapp-fallback
                className="min-h-11 w-full rounded-xl border border-emerald/50 px-4 py-2.5 text-center text-sm font-semibold text-emerald hover:bg-emerald/10"
              >
                Open WhatsApp message to customer
              </a>
            ) : null}
            {askTip ? (
              <div className="w-full rounded-xl border border-white/15 bg-white/5 p-3" role="group" aria-label="Did the customer tip?">
                <p className="text-sm font-semibold text-white">Did the customer give you a tip?</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void runJourneyAction("complete_journey", { customerTipped: true })}
                    className="min-h-11 flex-1 rounded-xl bg-emerald px-4 text-sm font-semibold text-navy disabled:opacity-60"
                  >
                    Yes, tipped
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void runJourneyAction("complete_journey", { customerTipped: false })}
                    className="min-h-11 flex-1 rounded-xl border border-white/15 px-4 text-sm font-semibold text-white disabled:opacity-60"
                  >
                    No tip
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setAskTip(false)}
                    className="min-h-11 rounded-xl px-3 text-sm text-white/70"
                  >
                    Cancel
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        )}

        {isOwner && (job.driverLocationPointCount ?? 0) > 0 && (
          <button
            type="button"
            disabled={evidenceBusy}
            onClick={() => void openJourneyEvidence()}
            className="rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:border-white/30 disabled:opacity-60"
          >
            {evidenceBusy ? "Loading…" : "Journey record"}
          </button>
        )}

        {!canOperateJourney && canShare && SERVICE_FLAGS.liveDriverTracking && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void toggleSharing()}
            className={`rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors disabled:opacity-60 ${
              isActive
                ? "bg-red-500/20 text-red-200 hover:bg-red-500/30"
                : "bg-emerald text-navy hover:bg-emerald/90"
            }`}
          >
            {isActive ? "Stop sharing location" : "Start sharing location"}
          </button>
        )}
        {SERVICE_FLAGS.liveDriverTracking && canOperateJourney && job.sharingActive && !isActive && <button type="button" disabled={busy} className="rounded-xl bg-emerald px-4 py-3 font-semibold text-navy disabled:opacity-60" onClick={() => {
          setBusy(true);
          void fetchJourneySession(driverKey, job.token).then(session => { onSessionChange(job.token, session.sessionToken); onSharingChange(job.token); }).catch(error => setError(error instanceof Error ? error.message : "Could not resume GPS")).finally(() => setBusy(false));
        }}>Resume GPS on this phone</button>}
        {!isRefunded && isOwner && (assignmentStatus === "pending" || assignmentStatus === "accepted") ? (
          <a
            href={buildWhatsAppDriverDetailsLink({
              customerName: job.customerName,
              customerMobile: job.customerMobile,
              tripDate: job.tripDate,
              tripTime: job.tripTime,
              driverName: job.assignedDriverName || assignForm.driverFirstName,
              carMake: job.assignedDriverCarMake || assignForm.driverCarMake,
              carModel: job.assignedDriverCarModel || assignForm.driverCarModel,
              carColour: job.assignedDriverCarColour || assignForm.driverCarColour,
              reg: job.assignedDriverReg || assignForm.driverReg,
            })}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:border-white/30"
          >
            Send via WhatsApp
          </a>
        ) : null}
        {canEdit && !editOpen && (
          <button
            type="button"
            onClick={openEdit}
            className="rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:border-white/30"
          >
            Edit booking
          </button>
        )}
        {canRefund && !refundConfirmOpen && !externalRefundConfirmOpen && (
          <button
            type="button"
            disabled={refundBusy}
            onClick={() => void startRefund()}
            className="rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-2.5 text-sm font-semibold text-red-200 transition-colors hover:bg-red-500/20 disabled:opacity-60"
          >
            {refundBusy && !refundConfirmOpen ? "Loading booking…" : "Issue refund"}
          </button>
        )}
        {canMarkExternal && !externalRefundConfirmOpen && !refundConfirmOpen && (
          <button
            type="button"
            disabled={refundBusy}
            onClick={() => {
              setRefundConfirmOpen(false);
              setExternalRefundConfirmOpen(true);
              setRefundMessage(null);
            }}
            className="rounded-xl border border-amber-400/40 bg-amber-500/10 px-4 py-2.5 text-sm font-semibold text-amber-100 transition-colors hover:bg-amber-500/20 disabled:opacity-60"
          >
            Mark as refunded
          </button>
        )}
        {showDemoRefund && (
          <button
            type="button"
            disabled
            title="Refunds are disabled in preview mode"
            className="cursor-not-allowed rounded-xl border border-red-400/20 bg-red-500/5 px-4 py-2.5 text-sm font-semibold text-red-200/60"
          >
            Issue refund
          </button>
        )}
      </div>

      {canEdit && editOpen && (
        <div className="mt-4 rounded-xl border border-white/10 bg-navy/40 p-4">
          <p className="text-sm font-semibold text-white">Edit booking</p>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <label className="block text-sm text-white/70">
              Date
              <input
                type="date"
                value={editForm.tripDate}
                onChange={(event) =>
                  setEditForm((current) => ({ ...current, tripDate: event.target.value }))
                }
                className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-4 py-3 text-white outline-none focus:border-emerald"
              />
            </label>
            <label className="block text-sm text-white/70">
              Time
              <input
                type="time"
                value={editForm.tripTime}
                onChange={(event) =>
                  setEditForm((current) => ({ ...current, tripTime: event.target.value }))
                }
                className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-4 py-3 text-white outline-none focus:border-emerald"
              />
            </label>
            <label className="block text-sm text-white/70 sm:col-span-2">
              Pickup
              <input
                type="text"
                value={editForm.pickupLabel}
                onChange={(event) =>
                  setEditForm((current) => ({ ...current, pickupLabel: event.target.value }))
                }
                className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-4 py-3 text-white outline-none focus:border-emerald"
              />
            </label>
            <label className="block text-sm text-white/70 sm:col-span-2">
              Drop-off
              <input
                type="text"
                value={editForm.dropoffLabel}
                onChange={(event) =>
                  setEditForm((current) => ({ ...current, dropoffLabel: event.target.value }))
                }
                className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-4 py-3 text-white outline-none focus:border-emerald"
              />
            </label>
            {isOwner && (
              <label className="block text-sm text-white/70">
                Mobile
                <input
                  type="tel"
                  value={editForm.customerMobile}
                  onChange={(event) =>
                    setEditForm((current) => ({ ...current, customerMobile: event.target.value }))
                  }
                  className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-4 py-3 text-white outline-none focus:border-emerald"
                />
              </label>
            )}
            <label className={`block text-sm text-white/70 ${isOwner ? "" : "sm:col-span-2"}`}>
              Flight number
              <input
                type="text"
                value={editForm.flightNumber}
                onChange={(event) =>
                  setEditForm((current) => ({ ...current, flightNumber: event.target.value }))
                }
                className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-4 py-3 text-white outline-none focus:border-emerald"
              />
            </label>
          </div>
          <div className="mt-4 flex flex-wrap gap-3">
            <button
              type="button"
              disabled={editBusy}
              onClick={() => void saveEdit()}
              className="rounded-xl bg-emerald px-4 py-2.5 text-sm font-bold text-navy transition-colors hover:bg-emerald/90 disabled:opacity-60"
            >
              {editBusy ? "Saving…" : "Save changes"}
            </button>
            <button
              type="button"
              disabled={editBusy}
              onClick={() => setEditOpen(false)}
              className="rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:border-white/30 disabled:opacity-60"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {editMessage && (
        <p className="mt-4 rounded-xl border border-emerald/30 bg-emerald/10 px-4 py-3 text-sm text-emerald-light">
          {editMessage}
        </p>
      )}

      {canRefund && refundConfirmOpen && refundBooking ? (
        <OwnerCancelRefundModal
          ownerKey={driverKey}
          booking={refundBooking}
          busy={refundBusy}
          onBusyChange={setRefundBusy}
          onClose={cancelRefund}
          onSuccess={handleJourneyRefundSuccess}
          onError={(message) => setRefundMessage(message)}
          openedFromLeg={job.journeyLeg === "return" || job.journeyLeg === "outbound" ? job.journeyLeg : null}
          legTrackingToken={job.token}
        />
      ) : null}

      {canMarkExternal && externalRefundConfirmOpen && (
        <div className="mt-4 rounded-xl border border-amber-400/35 bg-amber-500/10 p-4">
          <p className="text-sm font-semibold text-amber-50">
            Has this customer already been refunded manually in SumUp?
          </p>
          <p className="mt-2 text-sm leading-relaxed text-amber-50/85">
            Only use this if you have already refunded the customer outside this website. This will
            NOT send money. It does not call SumUp, closes the booking as Cancelled / Refunded,
            removes it from Upcoming, and keeps the original payment for audit. No refund email is
            sent.
          </p>
          <div className="mt-4 flex flex-wrap gap-3">
            <button
              type="button"
              disabled={refundBusy}
              onClick={() => void confirmExternalRefund()}
              className="rounded-xl bg-amber-300 px-4 py-2.5 text-sm font-bold text-navy transition-colors hover:bg-amber-200 disabled:opacity-60"
            >
              {refundBusy ? "Closing…" : "Yes — close as refunded"}
            </button>
            <button
              type="button"
              disabled={refundBusy}
              onClick={() => setExternalRefundConfirmOpen(false)}
              className="rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:border-white/30 disabled:opacity-60"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {refundMessage && (
        <p className="mt-4 rounded-xl border border-emerald/30 bg-emerald/10 px-4 py-3 text-sm text-emerald-light">
          {refundMessage}
        </p>
      )}

      {isPendingForDriver && (
        <p className="mt-4 rounded-xl border border-amber-400/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">
          You&apos;ve been assigned this job. Accept or decline at any time — live tracking opens on
          the day of travel.
        </p>
      )}

      {isActive && (
        <p className="mt-4 text-sm text-emerald">
          Sharing live location for this job. Keep this page open while driving — GPS pauses if
          the phone locks or Safari goes to the background.
        </p>
      )}

      {isOwner && driverSharingLive && !isActive && (
        <p className="mt-4 text-sm text-emerald">
          {job.activeDriverName ?? "Driver"}&apos;s live location is on the map below.
        </p>
      )}

      {job.customerSharingActive && !job.customer && trackingAvailable && (
        <p className="mt-4 text-sm text-white/60">
          Customer has opted in to share location — waiting for their GPS update.
        </p>
      )}

      {job.customer && trackingAvailable && (
        <p className="mt-4 text-sm text-emerald">
          Customer location is live on the map below.
        </p>
      )}

      {isOwner && showRecordedRoute && recordedRoute.length > 0 && !driverSharingLive && (
        <p className="mt-4 text-sm text-white/60">
          Recorded driver route shown below — supporting journey evidence for this booking.
        </p>
      )}

      {showMap && (
        <div className="mt-5 overflow-hidden rounded-xl border border-white/10">
          <LiveTrackMap markers={mapMarkers} route={recordedRoute} />
        </div>
      )}

      {evidenceOpen && evidence && (
        <div className="mt-5 rounded-xl border border-emerald/25 bg-emerald/5 p-4 sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-emerald">
                Journey record
              </p>
              <h3 className="mt-1 text-lg font-bold text-white">{evidence.customerName}</h3>
              <p className="mt-1 text-sm text-white/65">
                Ref {evidence.bookingReference}
                {evidence.amountPaid ? ` · ${evidence.amountPaid}` : ""}
                {evidence.paymentStatus ? ` · ${evidence.paymentStatus}` : ""}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setEvidenceOpen(false)}
              className="rounded-xl border border-white/15 px-3 py-2 text-sm text-white/80"
            >
              Close
            </button>
          </div>
          <p className="mt-3 text-xs text-white/50">{evidence.disclaimer}</p>
          <dl className="mt-4 grid gap-3 text-sm text-white/75 sm:grid-cols-2">
            <div>
              <dt className="text-white/40">Pickup</dt>
              <dd>{evidence.pickupLabel}</dd>
            </div>
            <div>
              <dt className="text-white/40">Destination</dt>
              <dd>{evidence.dropoffLabel}</dd>
            </div>
            <div>
              <dt className="text-white/40">Scheduled</dt>
              <dd>{evidence.pickupDisplay}</dd>
            </div>
            <div>
              <dt className="text-white/40">Status</dt>
              <dd>{evidence.journeyStatusLabel}</dd>
            </div>
            <div>
              <dt className="text-white/40">Tracking start</dt>
              <dd>{evidence.trackingStartedAt ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-white/40">Arrived pickup</dt>
              <dd>{evidence.arrivedPickupAt ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-white/40">Journey start</dt>
              <dd>{evidence.journeyStartedAt ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-white/40">Arrived destination</dt>
              <dd>{evidence.arrivedDestinationAt ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-white/40">Completed</dt>
              <dd>{evidence.journeyCompletedAt ?? "—"}</dd>
            </div>
            <div>
              <dt className="text-white/40">Duration</dt>
              <dd>
                {typeof evidence.durationMinutes === "number"
                  ? `${evidence.durationMinutes} min`
                  : "—"}
              </dd>
            </div>
            <div>
              <dt className="text-white/40">GPS points</dt>
              <dd>
                {evidence.pointCount}
                {evidence.points.some((p) => typeof p.accuracyMeters === "number")
                  ? ` · accuracy recorded where available`
                  : ""}
              </dd>
            </div>
          </dl>
          <p className="mt-4 text-xs text-white/45">
            Full Journey Evidence (map, timeline, print/PDF) opens in a dedicated owner-only page.
            {job.paymentReference ? (
              <>
                {" "}
                <a
                  href={`/owner/journey-evidence/?ref=${encodeURIComponent(job.paymentReference)}`}
                  className="font-semibold text-emerald underline"
                >
                  Open Journey Evidence
                </a>
              </>
            ) : (
              <>
                {" "}
                {/* Fallback only when no payment reference exists (legacy / unlinked job). */}
                <a
                  href={`/owner/journey-evidence/?token=${encodeURIComponent(job.token)}`}
                  className="font-semibold text-emerald underline"
                >
                  Open Journey Evidence
                </a>
              </>
            )}
          </p>
        </div>
      )}

      {assignMessage && <p className="mt-3 text-sm text-emerald">{assignMessage}</p>}
      {error && <p className="mt-3 text-sm text-red-300">{error}</p>}
    </article>
  );
}

export default function DriverPageClient({
  portal = "driver",
}: {
  portal?: "owner" | "driver";
} = {}) {
  const isOwnerPortal = portal === "owner";
  const keyStorage = portalKeyStorage(portal);
  const [driverKey, setDriverKey] = useState("");
  const [rememberOwnerDevice, setRememberOwnerDevice] = useState(true);
  const [savedKey, setSavedKey] = useState<string | null>(null);
  const [ownerToolTab, setOwnerToolTab] = useState<OwnerDashboardToolTab>("jobs");
  /**
   * Owner dashboard layout: "mobile" is the new mobile-first dashboard, "classic" the original.
   * Opt in with /owner/?ui=mobile (remembered on this device); switch back from More.
   */
  const [ownerUi, setOwnerUi] = useState<"classic" | "mobile">("classic");
  /** In the mobile layout: an existing tool (pricing, refunds…) is open, and which tab Back returns to. */
  const [mobileShowingClassic, setMobileShowingClassic] = useState(false);
  const [mobileReturnTab, setMobileReturnTab] = useState<OwnerMobileTab>("home");
  const [nameBoardPrefill, setNameBoardPrefill] = useState<NameBoardPrefill | null>(null);
  const [driverNameBoardOpen, setDriverNameBoardOpen] = useState(false);
  // Where the Name Board's Back button returns to (Jobs, More, Past…).
  const [nameBoardReturnTab, setNameBoardReturnTab] = useState<OwnerDashboardToolTab>("more");
  useEffect(() => {
    if (ownerToolTab !== "name-board") setNameBoardReturnTab(ownerToolTab);
  }, [ownerToolTab]);
  /** "Quote this customer again": carry the booking's details into Personal Quotes. */
  const quoteCustomerAgain = useCallback((booking: Parameters<typeof personalQuotePrefillFromBooking>[0]) => {
    savePersonalQuotePrefill(personalQuotePrefillFromBooking(booking));
    setOwnerToolTab("personal-quotes");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }, []);
  const [jobsDay, setJobsDay] = useState(() => todayLondonDate());
  const [isOwnerPreviewHost, setIsOwnerPreviewHost] = useState(false);
  const [sessionRole, setSessionRole] = useState<"owner" | "driver" | null>(
    isOwnerPortal ? "owner" : null,
  );
  const [driverName, setDriverName] = useState<string | null>(null);
  const [availableDrivers, setAvailableDrivers] = useState<string[]>([...DEMO_ROSTER]);
  const [jobs, setJobs] = useState<DriverJob[]>([]);
  const [pendingJobs, setPendingJobs] = useState<DriverJob[]>([]);
  const [calendarFocusJob, setCalendarFocusJob] = useState<DriverJob | null>(null);
  const [activeToken, setActiveToken] = useState<string | null>(null);
  const [trackingSessionToken, setTrackingSessionToken] = useState<string | null>(null);
  const [lastGpsAt, setLastGpsAt] = useState<number | null>(null);
  const [gpsStale, setGpsStale] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A My Jobs link waiting for the driver to choose "Remember me" before it is exchanged. */
  const [pendingAccess, setPendingAccess] = useState<string | null>(null);
  const [rememberPortalDevice, setRememberPortalDevice] = useState(false);
  const [rememberKeyDevice, setRememberKeyDevice] = useState(false);
  const [ownerKeyNotRemembered, setOwnerKeyNotRemembered] = useState(false);
  const unconfirmedSignOutToken = useRef<string | null>(null);
  const [signOutStatus, setSignOutStatus] = useState<null | "pending" | "confirmed" | "unconfirmed">(null);
  // Owner defaults to Upcoming so paid jobs with future trip dates show first.
  const [view, setView] = useState<DashboardView>(isOwnerPortal ? "upcoming" : "today");
  const [selectedDate, setSelectedDate] = useState(() => todayLondonDate());
  const watchIdRef = useRef<number | null>(null);
  const demoQueryHandledRef = useRef(false);
  const portalBootstrappedRef = useRef(false);

  const handleSessionChange = useCallback((token: string, sessionToken: string | null) => {
    void token;
    setTrackingSessionToken(sessionToken);
    if (!sessionToken) {
      setLastGpsAt(null);
      setGpsStale(false);
    }
  }, []);

  const isDemoDriverSession = savedKey === DEMO_DRIVER_KEY;
  const isDemoOwnerSession = savedKey === DEMO_OWNER_KEY;
  // Owner portal can never render as the driver role — force owner for this page.
  const viewRole = isOwnerPortal
    ? "owner"
    : isDemoDriverSession
      ? "driver"
      : isDemoOwnerSession
        ? "owner"
        : sessionRole;
  const viewDriverName = isOwnerPortal
    ? null
    : isDemoDriverSession
      ? DEMO_DRIVER_NAME
      : driverName;
  const isOwnerView = viewRole === "owner";
  const openNameBoardFromJob = useCallback(
    (passengerName: string) => {
      setNameBoardPrefill({ name: passengerName, requestId: Date.now() });
      if (isOwnerView) setOwnerToolTab("name-board");
      else setDriverNameBoardOpen(true);
      window.scrollTo({ top: 0 });
    },
    [isOwnerView],
  );

  const today = useMemo(() => todayLondonDate(), []);
  const groupedUpcoming = useMemo(() => groupJobsByDate(jobs), [jobs]);
  const pendingTokens = useMemo(
    () => new Set(pendingJobs.map((job) => job.token)),
    [pendingJobs],
  );
  const visibleJobs = useMemo(() => {
    if (viewRole !== "driver" || pendingTokens.size === 0) {
      return jobs;
    }

    return jobs.filter((job) => !pendingTokens.has(job.token));
  }, [jobs, pendingTokens, viewRole]);

  const activeVisibleJobs = useMemo(() => {
    if (!isOwnerView) return visibleJobs;
    return visibleJobs.filter((job) => !isOwnerCompletedDriverJob(job));
  }, [isOwnerView, visibleJobs]);

  const completedVisibleJobs = useMemo(() => {
    if (!isOwnerView) return [];
    return visibleJobs.filter((job) => isOwnerCompletedDriverJob(job));
  }, [isOwnerView, visibleJobs]);

  const groupedVisibleUpcoming = useMemo(() => {
    const groups = groupJobsByDate(activeVisibleJobs);
    // Past jobs: most recent day first.
    return view === "past" ? [...groups].reverse() : groups;
  }, [activeVisibleJobs, view]);

  const groupedOwnerSchedule = useMemo(
    () => (isOwnerView ? groupOwnerJobsByDateWithCompleted(visibleJobs) : []),
    [isOwnerView, visibleJobs],
  );

  const [completedOpenDays, setCompletedOpenDays] = useState<Record<string, boolean>>({});

  function toggleCompletedDay(date: string) {
    setCompletedOpenDays((current) => ({
      ...current,
      [date]: !current[date],
    }));
  }

  const [driversUnconfirmed, setDriversUnconfirmed] = useState(false);
  const loadJobs = useCallback(
    async (key: string) => {
      setLoading(true);
      setError(null);

      try {
        const [mainResponse, pendingResponse] = await Promise.all([
          view === "upcoming"
            ? fetchDriverJobs(key, { scope: "upcoming", days: 60 })
            : view === "past"
              ? fetchDriverJobs(key, {
                  scope: "range",
                  from: shiftLondonDate(today, -120),
                  to: shiftLondonDate(today, -1),
                })
              : fetchDriverJobs(key, {
                date: view === "today" ? today : selectedDate,
              }),
          fetchDriverJobs(key, { scope: "pending", days: 60 }),
        ]);
        setJobs(mainResponse.jobs);
        setPendingJobs(pendingResponse.jobs);
        setDriversUnconfirmed(Boolean(mainResponse.assignmentsUnconfirmed || pendingResponse.assignmentsUnconfirmed));
        if (key === DEMO_DRIVER_KEY) {
          setSessionRole("driver");
          setDriverName(DEMO_DRIVER_NAME);
        } else if (key === DEMO_OWNER_KEY) {
          setSessionRole("owner");
          setDriverName(null);
          setAvailableDrivers([...DEMO_ROSTER]);
        } else {
          if (mainResponse.role) {
            setSessionRole(mainResponse.role);
          }
          if (mainResponse.driverName) {
            setDriverName(mainResponse.driverName);
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "Could not load jobs";
        setError(
          isCompanySessionToken(key)
            ? "Your sign-in has ended or couldn't be checked. Try again in a minute, or sign out and enter your access key again."
            : isDriverPortalSessionToken(key)
            ? "This My Jobs link has expired. Open the latest link in your assignment email."
            : message.toLowerCase().includes("unauthorized") ||
                message.toLowerCase().includes("did not match")
              ? "Your driver key was not accepted. Sign out and re-enter the exact DRIVER_ACCESS_KEY from Cloudflare → Workers → reimagined-octo-meme → Secrets."
              : message,
        );
        setJobs([]);
        setPendingJobs([]);
      } finally {
        setLoading(false);
      }
    },
    [selectedDate, today, view],
  );

  useEffect(() => {
    if (!isOwnerPortal || typeof window === "undefined") return;
    const host = window.location.hostname.toLowerCase();
    setIsOwnerPreviewHost(host.includes("pages.dev") || host.includes("vercel.app"));
    const tab = new URLSearchParams(window.location.search).get("tab")?.trim().toLowerCase();
    if (tab === "availability") setOwnerToolTab("availability");
    if (tab === "pricing") setOwnerToolTab("pricing");
    if (tab === "postcode-pricing") setOwnerToolTab("postcode-pricing");
    if (tab === "google-ads") setOwnerToolTab("google-ads");
    if (tab === "name-board") setOwnerToolTab("name-board");
    if (tab === "past" || tab === "jobs" || tab === "more") setOwnerToolTab(tab);
  }, [isOwnerPortal]);

  useEffect(() => {
    if (!isOwnerPortal || typeof window === "undefined") return;
    try {
      const url = new URL(window.location.href);
      const requested = url.searchParams.get("ui")?.trim().toLowerCase();
      if (requested === "mobile" || requested === "classic") {
        window.localStorage.setItem(OWNER_UI_STORAGE, requested);
        url.searchParams.delete("ui");
        window.history.replaceState(null, "", url.toString());
      }
      setOwnerUi(window.localStorage.getItem(OWNER_UI_STORAGE) === "mobile" ? "mobile" : "classic");
    } catch {
      // Storage unavailable (private browsing): stay on the classic layout.
    }
  }, [isOwnerPortal]);

  const chooseOwnerUi = useCallback((next: "classic" | "mobile") => {
    try {
      window.localStorage.setItem(OWNER_UI_STORAGE, next);
    } catch {
      // Not remembered on this device; still switches for this visit.
    }
    setOwnerUi(next);
    setMobileShowingClassic(false);
    setOwnerToolTab("jobs");
    window.scrollTo({ top: 0 });
  }, []);

  // In the mobile layout, the existing tools' own "Back to More" returns to the mobile dashboard.
  useEffect(() => {
    if (ownerUi === "mobile" && mobileShowingClassic && ownerToolTab === "more") {
      setMobileShowingClassic(false);
    }
  }, [ownerUi, mobileShowingClassic, ownerToolTab]);

  const refreshJobs = useCallback(() => {
    if (savedKey) {
      void loadJobs(savedKey);
    }
  }, [loadJobs, savedKey]);

  const handleJobUpdated = useCallback((updatedJob: DriverJob) => {
    setJobs((current) => {
      const next = current.map((entry) => (entry.token === updatedJob.token ? updatedJob : entry));
      return next.sort((a, b) => a.pickupAt.localeCompare(b.pickupAt));
    });
  }, []);

  const handleAssignmentUpdated = useCallback(
    (updatedJob: DriverJob) => {
      setPendingJobs((current) => {
        if (updatedJob.assignmentStatus === "pending") {
          const exists = current.some((entry) => entry.token === updatedJob.token);
          const next = exists
            ? current.map((entry) => (entry.token === updatedJob.token ? updatedJob : entry))
            : [...current, updatedJob];
          return next.sort((a, b) => a.pickupAt.localeCompare(b.pickupAt));
        }

        return current.filter((entry) => entry.token !== updatedJob.token);
      });

      setJobs((current) => {
        if (
          viewRole === "driver" &&
          (updatedJob.assignmentStatus === "declined" ||
            updatedJob.assignmentStatus === "unassigned" ||
            !updatedJob.assignmentStatus)
        ) {
          return current.filter((entry) => entry.token !== updatedJob.token);
        }

        const exists = current.some((entry) => entry.token === updatedJob.token);
        const next = exists
          ? current.map((entry) => (entry.token === updatedJob.token ? updatedJob : entry))
          : [...current, updatedJob];

        return next.sort((a, b) => a.pickupAt.localeCompare(b.pickupAt));
      });
    },
    [viewRole],
  );

  const loadDriverRoster = useCallback(async (key: string) => {
    try {
      const roster = await fetchDriverRoster(key);
      if (roster.length > 0) {
        setAvailableDrivers(roster);
      }
    } catch {
      // Keep default roster if fetch fails.
    }
  }, []);

  const unlockWithKey = useCallback(
    async (rawKey: string) => {
      const trimmed = rawKey.trim();
      if (!trimmed) {
        return;
      }

      setLoading(true);
      setError(null);
      setDriverKey(trimmed);

      try {
        const keyToUse = trimmed;

        if (isOwnerPortal) {
          // Owner page: live OWNER_ACCESS_KEY, or explicit demo preview key only.
          if (keyToUse === DEMO_DRIVER_KEY) {
            setError(
              "That is the driver key. Enter your live OWNER_ACCESS_KEY for the owner dashboard.",
            );
            return;
          }
          if (keyToUse !== DEMO_OWNER_KEY) {
            const liveStatus = await fetchDriverStatus(keyToUse);
            if (!liveStatus.ok || liveStatus.role !== "owner") {
              setError(
                liveStatus.error ??
                  "That key is not the live owner key. Enter OWNER_ACCESS_KEY from Cloudflare → Workers → reimagined-octo-meme → Settings → Variables and Secrets.",
              );
              return;
            }
          }
        }

        const result = await verifyDriverAccessKey(keyToUse);
        if (!result.ok) {
          setError(
            result.message ??
              "That access key was not accepted. Check OWNER_ACCESS_KEY or DRIVER_ACCESS_KEY on the reimagined-octo-meme worker in Cloudflare.",
          );
          return;
        }

        const status = await fetchDriverStatus(keyToUse);

        if (keyToUse === DEMO_DRIVER_KEY) {
          setSessionRole("driver");
          setDriverName(DEMO_DRIVER_NAME);
        } else if (keyToUse === DEMO_OWNER_KEY) {
          setSessionRole("owner");
          setDriverName(null);
          setAvailableDrivers([...DEMO_ROSTER]);
        } else if (status.role) {
          setSessionRole(status.role);
          if (status.role === "owner") {
            setDriverName(null);
          }
        } else if (!status.ok && status.hasOwnerKey === false && !status.hasDriverKey) {
          setError(
            "No access keys are configured on the worker. Open /owner/ for the owner preview, or set OWNER_ACCESS_KEY / DRIVER_ACCESS_KEY in Cloudflare.",
          );
          return;
        }

        if (
          !isOwnerPortal &&
          keyToUse !== DEMO_DRIVER_KEY &&
          keyToUse !== DEMO_OWNER_KEY &&
          status.driverName
        ) {
          setDriverName(status.driverName);
        }
        if (keyToUse === DEMO_OWNER_KEY || status.role === "owner") {
          if (status.availableDrivers?.length) {
            setAvailableDrivers(status.availableDrivers);
          } else if (keyToUse !== DEMO_OWNER_KEY) {
            await loadDriverRoster(keyToUse);
          } else {
            setAvailableDrivers([...DEMO_ROSTER]);
          }
        }

        if (typeof window !== "undefined") {
          const url = new URL(window.location.href);
          if (url.searchParams.has("demo")) {
            url.searchParams.delete("demo");
            window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
          }
        }

        setOwnerKeyNotRemembered(false);
        if (!isOwnerPortal && rememberKeyDevice && keyToUse !== DEMO_DRIVER_KEY && keyToUse !== DEMO_OWNER_KEY) {
          const remembered = await rememberCompanyAccessKey(keyToUse);
          if (remembered !== "owner-key") {
            // From here on the page uses the session. The key is in neither storage nor memory.
            storePortalSession(remembered.sessionToken, true);
            window.sessionStorage.removeItem(keyStorage);
            unconfirmedSignOutToken.current = null;
            setSignOutStatus(null);
            setRememberKeyDevice(false);
            setDriverKey("");
            setSessionRole("driver");
            setDriverName(remembered.driverName ?? status.driverName ?? null);
            setSavedKey(remembered.sessionToken);
            return;
          }
          setOwnerKeyNotRemembered(true);
        }

        window.sessionStorage.setItem(keyStorage, keyToUse);
        if (isOwnerPortal && keyToUse !== DEMO_OWNER_KEY) {
          if (rememberOwnerDevice) {
            try {
              window.localStorage.setItem(OWNER_REMEMBERED_KEY_STORAGE, keyToUse);
            } catch {
              // Private browsing: the key still lasts for this session.
            }
          } else {
            forgetRememberedOwnerKey();
          }
        }
        setDriverKey(keyToUse);
        setSavedKey(keyToUse);
        await loadJobs(keyToUse);
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not verify access key");
      } finally {
        setLoading(false);
      }
    },
    [isOwnerPortal, keyStorage, loadDriverRoster, loadJobs, rememberKeyDevice, rememberOwnerDevice],
  );

  const unlock = async () => {
    await unlockWithKey(driverKey);
  };

  useEffect(() => {
    if (portalBootstrappedRef.current) {
      return;
    }
    portalBootstrappedRef.current = true;

    const stored =
      window.sessionStorage.getItem(keyStorage)?.trim() ||
      (isOwnerPortal ? readRememberedOwnerKey() : "");

    // /owner/ — restore a live owner session only. Never auto-open the demo.
    // Always clear loading when there is no valid session so the key form shows.
    if (isOwnerPortal) {
      if (stored === DEMO_OWNER_KEY || stored === DEMO_DRIVER_KEY) {
        window.sessionStorage.removeItem(keyStorage);
        forgetRememberedOwnerKey();
        setLoading(false);
        return;
      }

      if (stored) {
        setLoading(true);
        void fetchDriverStatus(stored)
          .then((status) => {
            if (status.ok && status.role === "owner") {
              // Other owner pages read the session copy.
              window.sessionStorage.setItem(keyStorage, stored);
              setSessionRole("owner");
              setDriverName(null);
              setSavedKey(stored);
              if (status.availableDrivers?.length) {
                setAvailableDrivers(status.availableDrivers);
              }
              void loadJobs(stored);
              return;
            }
            // Rejected key (e.g. rotated in Cloudflare): ask again.
            window.sessionStorage.removeItem(keyStorage);
            forgetRememberedOwnerKey();
            setLoading(false);
          })
          .catch(() => {
            // Network failure: keep the remembered key for the next visit.
            window.sessionStorage.removeItem(keyStorage);
            setLoading(false);
          });
        return;
      }

      setLoading(false);
      return;
    }

    const access = new URLSearchParams(window.location.search).get("access")?.trim() ?? "";
    if (access.startsWith("dpl_")) {
      // The link leaves the address bar at once; it is kept only in memory until the driver chooses.
      const url = new URL(window.location.href);
      url.searchParams.delete("access");
      window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
      // Already signed in here: keep that session rather than asking again.
      const existing = readPortalSession();
      if (existing) {
        setSessionRole("driver");
        setSavedKey(existing);
        return;
      }
      setPendingAccess(access);
      setLoading(false);
      return;
    }

    const portalSession = readPortalSession();
    if (portalSession) {
      setSessionRole("driver");
      setSavedKey(portalSession);
      return;
    }

    if (stored && stored !== DEMO_OWNER_KEY) {
      if (stored === DEMO_DRIVER_KEY) {
        setSessionRole("driver");
        setDriverName(DEMO_DRIVER_NAME);
      }
      setSavedKey(stored);
      void loadJobs(stored);
    }
  }, [isOwnerPortal, keyStorage, loadJobs, unlockWithKey]);

  useEffect(() => {
    if (!savedKey) {
      return;
    }

    void loadJobs(savedKey);

    const shouldPoll = viewRole === "driver" || view === "today";
    if (!shouldPoll) {
      return;
    }

    // Refresh once a minute, and only while the tab is on screen. Each refresh
    // costs hundreds of Worker storage reads, so a background tab must not poll.
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") void loadJobs(savedKey);
    };
    const interval = window.setInterval(refreshIfVisible, 60_000);
    document.addEventListener("visibilitychange", refreshIfVisible);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [loadJobs, savedKey, viewRole, view]);

  useEffect(() => {
    if (!savedKey || !activeToken || !navigator.geolocation) {
      return;
    }
    setLastGpsAt(null);
    setGpsStale(false);

    const sendPosition = (position: GeolocationPosition) => {
      void postDriverLocation(
        savedKey,
        activeToken,
        position.coords.latitude,
        position.coords.longitude,
        {
          ...(trackingSessionToken ? { sessionToken: trackingSessionToken } : {}),
          ...(Number.isFinite(position.coords.accuracy)
            ? { accuracy: position.coords.accuracy }
            : {}),
          ...(typeof position.coords.speed === "number" && Number.isFinite(position.coords.speed)
            ? { speed: position.coords.speed }
            : {}),
          ...(typeof position.coords.heading === "number" &&
          Number.isFinite(position.coords.heading)
            ? { heading: position.coords.heading }
            : {}),
        },
      ).then((result) => {
        if (result.stored) { setLastGpsAt(Date.now()); setGpsStale(false); }
      }).catch(() => {
        setGpsStale(true);
      });
    };

    const onGeoError = () => {
      setGpsStale(true);
    };

    watchIdRef.current = navigator.geolocation.watchPosition(sendPosition, onGeoError, {
      enableHighAccuracy: true,
      maximumAge: 15_000,
      timeout: 20_000,
    });

    const heartbeat = window.setInterval(() => navigator.geolocation.getCurrentPosition(sendPosition, onGeoError, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 }), 20000);

    const staleTimer = window.setInterval(() => {
      setLastGpsAt((prev) => {
        if (prev && Date.now() - prev >= DRIVER_GPS_STALE_MS) {
          setGpsStale(true);
        }
        return prev;
      });
    }, 15_000);

    return () => {
      window.clearInterval(staleTimer);
      window.clearInterval(heartbeat);
      if (watchIdRef.current !== null) {
        navigator.geolocation.clearWatch(watchIdRef.current);
        watchIdRef.current = null;
      }
    };
  }, [activeToken, savedKey, trackingSessionToken]);

  useEffect(() => {
    // Soft-hidden via SERVICE_FLAGS.trackingDemo — public ?demo= links disabled when false
    if (!SERVICE_FLAGS.trackingDemo || isOwnerPortal || demoQueryHandledRef.current) {
      return;
    }

    const demoRole = readDemoQueryParam();
    if (!demoRole) {
      return;
    }

    demoQueryHandledRef.current = true;
    const wantedKey = demoRole === "owner" ? DEMO_OWNER_KEY : DEMO_DRIVER_KEY;
    if (demoRole === "owner") {
      window.location.replace("/owner/");
      return;
    }

    const stored = window.sessionStorage.getItem(DRIVER_KEY_STORAGE)?.trim();
    if (stored === wantedKey) {
      return;
    }

    window.sessionStorage.removeItem(DRIVER_KEY_STORAGE);
    setSavedKey(null);
    setSessionRole(null);
    setDriverName(null);
    setJobs([]);
    setPendingJobs([]);
    setActiveToken(null);
    void unlockWithKey(wantedKey);
  }, [isOwnerPortal, unlockWithKey]);

  useEffect(() => {
    if (!savedKey) {
      document.title = `Bookings dashboard | ${SITE.name}`;
      return;
    }

    document.title = isOwnerView
      ? `Owner dashboard | ${SITE.name}`
      : `Driver dashboard | ${SITE.name}`;
  }, [isOwnerView, savedKey]);

  const profilePanel = savedKey ? (
    isOwnerView ? (
      <>
        <OwnerAccountProfilePanel ownerKey={savedKey} />
        <DriverProfilePanel
          accessKey={savedKey}
          isOwner
          driverName={viewDriverName}
          defaultCollapsed
        />
      </>
    ) : isDriverPortalSessionToken(savedKey) && !isCompanySessionToken(savedKey) ? null : (
      <DriverProfilePanel
        accessKey={savedKey}
        isOwner={false}
        driverName={viewDriverName}
        defaultCollapsed={isDemoDriverSession}
      />
    )
  ) : null;

  const openPendingAccess = () => {
    const access = pendingAccess;
    if (!access) return;
    const remember = rememberPortalDevice;
    setLoading(true);
    setError(null);
    void exchangeDriverPortalAccess(access, remember)
      .then((session) => {
        storePortalSession(session.sessionToken, remember);
        unconfirmedSignOutToken.current = null;
        setSignOutStatus(null);
        setPendingAccess(null);
        setSessionRole("driver");
        setDriverName(session.driverName ?? null);
        setSavedKey(session.sessionToken);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : "This My Jobs link could not be opened");
        setLoading(false);
      });
  };

  const confirmServerSignOut = (portalToken: string) => {
    // The token is held in memory only (never storage, never logged) so "Try again" can retry.
    unconfirmedSignOutToken.current = portalToken;
    setSignOutStatus("pending");
    void signOutDriverPortalSession(portalToken).then((confirmed) => {
      if (unconfirmedSignOutToken.current !== portalToken) return;
      if (confirmed) unconfirmedSignOutToken.current = null;
      setSignOutStatus(confirmed ? "confirmed" : "unconfirmed");
    });
  };

  const signOut = () => {
    // Sign out = forget this phone: end the My Jobs session on the server too, not just here.
    // This phone forgets it at once; the message below says whether the server confirmed it.
    const portalToken = readPortalSession();
    if (portalToken) confirmServerSignOut(portalToken);
    else setSignOutStatus(null);
    window.sessionStorage.removeItem(keyStorage);
    clearPortalSession();
    forgetRememberedOwnerKey();
    setSavedKey(null);
    setJobs([]);
    setPendingJobs([]);
    setActiveToken(null);
    setSessionRole(null);
    setDriverName(null);
    setAvailableDrivers([]);
    setDriverKey("");
    setRememberKeyDevice(false);
    setOwnerKeyNotRemembered(false);
    setError(null);
  };

  const mobileLayout = isOwnerPortal && isOwnerView && Boolean(savedKey) && ownerUi === "mobile";

  if (mobileLayout && savedKey && !mobileShowingClassic) {
    return (
      <NameBoardLauncherContext.Provider value={openNameBoardFromJob}>
        <OwnerMobileApp
          ownerKey={savedKey}
          initialTab={mobileReturnTab}
          onOpenTool={(tool, options) => {
            if (options?.date) setJobsDay(options.date);
            setMobileReturnTab(options?.returnTab ?? "more");
            setOwnerToolTab(tool);
            setMobileShowingClassic(true);
            window.scrollTo({ top: 0 });
          }}
          onSwitchToClassic={() => chooseOwnerUi("classic")}
          onSignOut={signOut}
        />
      </NameBoardLauncherContext.Provider>
    );
  }

  const mobileToolTitle =
    OWNER_MORE_DESTINATIONS.find((item) => item.id === ownerToolTab)?.label ??
    (ownerToolTab === "jobs" ? "Jobs & calendar" : ownerToolTab === "past" ? "Past jobs" : ownerToolTab === "availability" ? "Availability" : "Owner tools");

  return (
    <NameBoardLauncherContext.Provider value={savedKey ? openNameBoardFromJob : null}>
      <div className={mobileLayout ? ownerMobileStyles.app : undefined} style={mobileLayout ? { background: "#071C38" } : undefined}>
      {mobileLayout ? (
        <div className={ownerMobileStyles.classicBar}>
          <button
            type="button"
            className={ownerMobileStyles.backButton}
            onClick={() => {
              setMobileShowingClassic(false);
              window.scrollTo({ top: 0 });
            }}
          >
            <OwnerMobileBackIcon size={24} />
            Back
          </button>
          <p className={ownerMobileStyles.classicTitle}>{mobileToolTitle}</p>
        </div>
      ) : null}
      {mobileLayout ? null : (
      <OwnerPortalHeader
        variant={isOwnerPortal ? "owner" : "driver"}
        title={isOwnerPortal ? "Owner Dashboard" : "My Jobs"}
      />
      )}
      <main
        data-staff-page
        className={
          mobileLayout
            ? "min-h-screen overflow-x-clip bg-navy pb-16 pt-6"
            : "min-h-screen overflow-x-clip bg-navy pb-16 pt-[calc(4.75rem+env(safe-area-inset-top))] md:pt-[calc(4.5rem+env(safe-area-inset-top))]"
        }
      >
        <div className={`mx-auto w-full min-w-0 px-4 sm:px-6 min-[64rem]:px-8 ${isOwnerPortal ? "max-w-5xl" : "max-w-3xl"}`}>
          <header className={mobileLayout ? "hidden" : "mb-8"}>
            <p className="text-sm font-semibold uppercase tracking-widest text-emerald">
              {isOwnerView
                ? "Owner dashboard"
                : !savedKey
                  ? "Driver login"
                  : "Driver dashboard"}
            </p>
            <h1 className="mt-2 text-3xl font-bold text-white sm:text-4xl">
              {isOwnerPortal ? "Bookings" : "My Jobs"}
            </h1>
            {isOwnerPortal && isOwnerPreviewHost ? (
              <p className="mt-3 rounded-xl border border-amber-400/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-50">
                {/:\/\/(matni-dashboard-staging|reimagined-octo-meme-bespoke-preview)\./.test(resolveWorkerBaseUrl())
                  ? "Isolated staging copy with its own test data. Nothing here reaches real customers or the live site."
                  : "Preview connected to the live booking data. Saving availability or jobs updates the live system."}
              </p>
            ) : null}
            <p className="mt-3 text-white/70">
              {isOwnerView ? (
                ownerToolTab === "jobs" ? (
                  "Website booking status, today’s jobs, and the calendar."
                ) : (
                  "Owner tools for availability, payments, and bookings."
                )
              ) : !savedKey ? (
                SERVICE_FLAGS.trackingDemo ? (
                  <>
                    Driver dashboard. For the owner view go to{" "}
                    <a href="/owner/" className="text-emerald underline-offset-2 hover:underline">
                      /owner/
                    </a>
                    .
                  </>
                ) : (
                  <>
                    Open the My Jobs link in your assignment email. After you accept, this page
                    shows only your journeys, your pay, and the customer&apos;s mobile.
                  </>
                )
              ) : (
                <>
                  Accept assigned jobs at any time — live tracking starts on the day of travel,
                  from about 1 hour before pickup. For airport pickups, your flight number and
                  live arrival status are shown on each job.
                </>
              )}
            </p>
          </header>

          {savedKey && !isOwnerPortal && ownerKeyNotRemembered ? (
            <p role="status" data-owner-key-note className="mb-6 rounded-2xl p-4 text-sm font-semibold" style={{ background: "#fff4d6", color: "#5c3b00", WebkitTextFillColor: "#5c3b00", border: "1px solid #d99a00" }}>
              That&apos;s your owner key, so it isn&apos;t remembered here. To stay signed in, use your{" "}
              <a href="/owner/" className="underline">Owner Dashboard</a>.
            </p>
          ) : null}

          {!savedKey && !isOwnerPortal && pendingAccess ? (
            <section className="rounded-2xl border border-emerald/35 bg-emerald/5 p-6 sm:p-8">
              <h2 className="text-lg font-bold text-white">Open My Jobs</h2>
              <p className="mt-2 text-sm text-white/70">Your link is ready. Choose whether this phone should stay signed in.</p>
              <label className="mt-5 flex items-start gap-3 text-sm text-white/85">
                <input
                  type="checkbox"
                  checked={rememberPortalDevice}
                  onChange={(event) => setRememberPortalDevice(event.target.checked)}
                  className="mt-0.5 h-5 w-5 accent-emerald"
                />
                <span>
                  <span className="block font-semibold text-white">Remember me on this iPhone</span>
                  <span className="mt-1 block text-white/65">
                    {rememberPortalDevice
                      ? "Stays signed in for 30 days each time you use it, up to 90 days. Sign out to forget this phone."
                      : "Not ticked: you stay signed in for up to 12 hours."}{" "}
                    Don&apos;t tick on a shared or borrowed phone.
                  </span>
                </span>
              </label>
              {error ? <p className="mt-4 text-sm text-red-300">{error}</p> : null}
              <button
                type="button"
                onClick={openPendingAccess}
                disabled={loading}
                className="mt-5 w-full rounded-xl bg-emerald px-5 py-3.5 text-sm font-bold text-navy transition-colors hover:bg-emerald/90 disabled:opacity-60 sm:w-auto"
              >
                {loading ? "Opening…" : "Open my jobs"}
              </button>
            </section>
          ) : !savedKey ? (
            <>
            {!isOwnerPortal && signOutStatus ? (
              <div
                role="status"
                data-sign-out-status={signOutStatus}
                className={`mb-4 rounded-2xl border p-4 text-sm ${
                  signOutStatus === "unconfirmed" ? "border-amber-300/40 bg-amber-300/10 text-amber-100" : "border-white/15 bg-white/[0.03] text-white/80"
                }`}
              >
                {signOutStatus === "pending"
                  ? "Signed out on this phone. Checking with the server…"
                  : signOutStatus === "confirmed"
                    ? "Signed out on this phone and on the server."
                    : "Signed out on this phone, but the server couldn't confirm it. If the phone is lost or shared, try again or ask the office to reissue your My Jobs link."}
                {signOutStatus === "unconfirmed" && unconfirmedSignOutToken.current ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (unconfirmedSignOutToken.current) confirmServerSignOut(unconfirmedSignOutToken.current);
                    }}
                    className="mt-3 block rounded-xl border border-amber-200/50 px-4 py-2 font-semibold text-amber-50"
                  >
                    Try again
                  </button>
                ) : null}
              </div>
            ) : null}
            {isOwnerPortal && loading ? (
              <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-8 text-white/70">
                Checking saved owner session…
              </div>
            ) : (
            <section className="rounded-2xl border border-emerald/35 bg-emerald/5 p-6 sm:p-8">
              {/* Soft-hidden via SERVICE_FLAGS.trackingDemo — set true in data.ts to restore */}
              {SERVICE_FLAGS.trackingDemo ? (
                <>
                  <div className={`grid gap-3 ${isOwnerPortal ? "" : "sm:grid-cols-2"}`}>
                    {!isOwnerPortal && (
                      <a
                        href="/owner/"
                        className="rounded-2xl border border-emerald/40 bg-emerald/10 px-5 py-5 text-left transition-colors hover:border-emerald hover:bg-emerald/15"
                      >
                        <p className="text-xs font-semibold uppercase tracking-wider text-emerald">
                          Owner dashboard
                        </p>
                        <p className="mt-2 text-lg font-bold text-white">Go to /owner/</p>
                        <p className="mt-2 text-sm text-white/65">
                          Assign jobs, payments, refunds, GPS audit
                        </p>
                      </a>
                    )}
                    <button
                      type="button"
                      disabled={loading}
                      onClick={() =>
                        void unlockWithKey(isOwnerPortal ? DEMO_OWNER_KEY : DEMO_DRIVER_KEY)
                      }
                      className="rounded-2xl border border-white/15 bg-white/[0.02] px-5 py-5 text-left transition-colors hover:border-white/30 hover:bg-white/[0.04] disabled:opacity-60"
                    >
                      <p className="text-xs font-semibold uppercase tracking-wider text-white/50">
                        {isOwnerPortal ? "Owner preview" : "Driver preview"}
                      </p>
                      <p className="mt-2 text-lg font-bold text-white">
                        {isOwnerPortal ? "Open owner preview" : "Open driver preview"}
                      </p>
                      <p className="mt-2 text-sm text-white/65">
                        {isOwnerPortal
                          ? "Sample jobs only — uses demo-owner-key"
                          : "Sample jobs only — uses demo-driver-key"}
                      </p>
                    </button>
                  </div>
                  <div className="my-6 border-t border-white/10" />
                </>
              ) : null}

              <p className="text-xs font-semibold uppercase tracking-wider text-emerald">
                {isOwnerPortal ? "Sign in" : "Company driver"}
              </p>
              <h2 className="mt-1 text-xl font-bold text-white">
                {isOwnerPortal ? "Enter your owner access key" : "Or use the company driver key"}
              </h2>
              <label htmlFor="owner-access-key" className="mt-5 block text-sm font-medium text-white/70">
                {isOwnerPortal
                  ? "Owner access key"
                  : SERVICE_FLAGS.trackingDemo
                    ? "Or enter a live access key"
                    : "Access key"}
              </label>
              <input
                id="owner-access-key"
                name="owner-access-key"
                type="password"
                autoComplete="current-password"
                autoFocus={isOwnerPortal}
                value={driverKey}
                onChange={(event) => setDriverKey(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void unlock();
                  }
                }}
                className="mt-2 w-full rounded-xl border border-white/15 bg-navy px-4 py-3 text-white outline-none focus:border-emerald"
                placeholder={isOwnerPortal ? "Paste your owner key" : "Paste your access key"}
              />
              <p className="mt-3 text-sm text-white/55">
                {isOwnerPortal ? (
                  <>
                    Paste the <span className="text-white/75">OWNER_ACCESS_KEY</span> from Cloudflare
                    → Workers → <span className="text-white/75">reimagined-octo-meme</span> →
                    Settings → Variables and Secrets, then tap Open dashboard.
                  </>
                ) : (
                  <>
                    Use the driver access key from Cloudflare → Workers →{" "}
                    <span className="text-white/75">reimagined-octo-meme</span>.
                    {SERVICE_FLAGS.trackingDemo
                      ? " Until that secret is set, use the preview button above."
                      : null}
                  </>
                )}
              </p>
              {isOwnerPortal ? (
                <label className="mt-4 flex min-h-11 items-center gap-3 text-sm text-white/80">
                  <input
                    type="checkbox"
                    checked={rememberOwnerDevice}
                    onChange={(event) => setRememberOwnerDevice(event.target.checked)}
                    className="h-5 w-5 accent-emerald"
                  />
                  Remember this device (stay signed in until you sign out)
                </label>
              ) : (
                <label className="mt-5 flex min-h-11 items-start gap-3 text-sm text-white/85">
                  <input
                    type="checkbox"
                    checked={rememberKeyDevice}
                    onChange={(event) => setRememberKeyDevice(event.target.checked)}
                    className="mt-0.5 h-5 w-5 shrink-0 accent-emerald"
                  />
                  <span>
                    <span className="block font-semibold text-white">Remember me on this device</span>
                    <span className="mt-1 block text-white/65">
                      {rememberKeyDevice
                        ? "Stays signed in for 30 days after each use, 90 at most. Your key isn't saved."
                        : "You'll need your key again next time."}{" "}
                      Don&apos;t tick on a shared phone.
                    </span>
                  </span>
                </label>
              )}
              {error && (
                <p className="mt-4 rounded-xl border border-red-400/30 bg-red-500/10 px-4 py-3 text-sm text-red-100">
                  {error}
                </p>
              )}
              <button
                type="button"
                onClick={() => void unlock()}
                disabled={loading || !driverKey.trim()}
                className="mt-5 w-full rounded-xl bg-emerald px-5 py-3.5 text-sm font-bold text-navy transition-colors hover:bg-emerald/90 disabled:opacity-60 sm:w-auto"
              >
                {loading ? "Checking key…" : isOwnerPortal ? "Open dashboard" : "Open with access key"}
              </button>
            </section>
            )}
            </>
          ) : (
            <>
              {isDemoOwnerSession && (
                <div className="mb-6 rounded-xl border border-amber-400/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">
                  <p>
                    You&apos;re on the <strong>demo</strong> owner preview (sample jobs only). Sign
                    out and enter your live <strong>OWNER_ACCESS_KEY</strong> for real bookings.
                  </p>
                </div>
              )}

              {isOwnerPortal && !isDemoOwnerSession && (
                <div className="mb-6 rounded-xl border border-emerald/30 bg-emerald/10 px-4 py-3 text-sm text-emerald-light">
                  <p>
                    {/:\/\/(matni-dashboard-staging|reimagined-octo-meme-bespoke-preview)\./.test(resolveWorkerBaseUrl())
                      ? "Test dashboard — test data only, not your live bookings."
                      : "Live owner dashboard — real customer bookings from the website."}
                  </p>
                </div>
              )}

              {isDemoDriverSession && (
                <div className="mb-6 rounded-xl border border-amber-400/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">
                  <p>
                    You&apos;re on the <strong>driver</strong> dashboard — for the owner view use{" "}
                    <strong>/owner/</strong>.
                  </p>
                  <a
                    href="/owner/"
                    className="mt-3 inline-flex rounded-xl bg-emerald px-4 py-2 text-sm font-semibold text-navy transition-colors hover:bg-emerald/90"
                  >
                    Go to owner dashboard
                  </a>
                </div>
              )}

              <div className={mobileLayout ? "hidden" : "mb-6 flex flex-wrap items-center justify-between gap-3"}>
                <p className="text-sm text-white/60">
                  {SITE.name}
                  {isOwnerView
                    ? " · Owner"
                    : viewDriverName
                      ? ` · ${viewDriverName}`
                      : " · Driver"}
                </p>
                <button
                  type="button"
                  onClick={signOut}
                  className="text-sm text-white/50 transition-colors hover:text-white"
                >
                  Sign out
                </button>
              </div>

              {isOwnerView && savedKey && !mobileLayout ? (
                <OwnerDashboardToolSwitcher
                  value={ownerToolTab}
                  onChange={setOwnerToolTab}
                />
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "jobs" && !mobileLayout ? (
                <div className="mb-4 flex justify-end">
                  <button
                    type="button"
                    onClick={() => setOwnerToolTab("name-board")}
                    className="min-h-11 rounded-xl border border-emerald/40 bg-emerald/10 px-4 text-sm font-semibold text-white"
                    data-open-name-board-quick
                  >
                    Name board
                  </button>
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "availability" ? (
                <div
                  id="owner-tool-panel-availability"
                  role="tabpanel"
                  aria-labelledby="owner-tool-tab-availability"
                >
                  <OwnerSmartAvailabilityPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "pricing" ? (
                <div
                  id="owner-tool-panel-pricing"
                  role="tabpanel"
                  aria-labelledby="owner-tool-tab-pricing"
                >
                  <OwnerPricingPanel ownerKey={savedKey} aboveMobileNav={mobileLayout} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "empty-legs" ? (
                <div id="owner-tool-panel-empty-legs" role="tabpanel" aria-label="Empty Legs">
                  <OwnerToolBackBar title="Empty Legs" onBack={() => setOwnerToolTab("more")} />
                  <OwnerEmptyLegsPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {process.env.NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD === "1" && isOwnerView && savedKey && ownerToolTab === "smart-journey" ? (
                <div id="owner-tool-panel-smart-journey" role="tabpanel" aria-label="Smart Journey">
                  <OwnerToolBackBar title="Smart Journey" onBack={() => setOwnerToolTab("more")} />
                  <OwnerSmartJourneyPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {process.env.NEXT_PUBLIC_SOCIAL_CENTRE_DASHBOARD === "1" && isOwnerView && savedKey && ownerToolTab === "social-media" ? (
                <div id="owner-tool-panel-social-media" role="tabpanel" aria-label="Social Media Centre">
                  {mobileLayout ? null : <OwnerToolBackBar title="Social Media Centre" onBack={() => setOwnerToolTab("more")} />}
                  <OwnerSocialCentrePanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "postcode-pricing" ? (
                <div id="owner-tool-panel-postcode-pricing" role="tabpanel" aria-label="Postcode Pricing">
                  <OwnerPostcodePricingPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "google-ads" ? (
                <div id="owner-tool-panel-google-ads" role="tabpanel" aria-label="Google Ads upload">
                  <OwnerGoogleAdsFeedPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "inbox" ? (
                <div id="owner-tool-panel-inbox" role="tabpanel" aria-label="Inbox">
                  <OwnerInboxPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "marketing" ? (
                <div id="owner-tool-panel-marketing" role="tabpanel" aria-label="Promo Codes & Email Marketing" className="space-y-6">
                  <OwnerChristmasVideoPanel ownerKey={savedKey} />
                  <OwnerPromoCodesPanel ownerKey={savedKey} />
                  <OwnerMarketingPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "whatsapp" ? (
                <div id="owner-tool-panel-whatsapp" role="tabpanel" aria-label="WhatsApp chats">
                  <OwnerWhatsAppChatsPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "whatsapp-centre" ? (
                <div id="owner-tool-panel-whatsapp-centre" role="tabpanel" aria-label="WhatsApp Message Centre">
                  <OwnerToolBackBar title="WhatsApp Message Centre" onBack={() => setOwnerToolTab("more")} />
                  <OwnerWhatsAppMessageCentre ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "bespoke-requests" ? (
                <div role="tabpanel" aria-label="Event and Business Class requests" data-bespoke-owner-panel>
                  <OwnerToolBackBar title="Event & Business Class" onBack={() => setOwnerToolTab("more")} />
                  <OwnerBespokeRequestsPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "golf-enquiries" ? (
                <div role="tabpanel" aria-label="Golf enquiries" data-bespoke-owner-panel>
                  <OwnerToolBackBar title="Golf enquiries" onBack={() => setOwnerToolTab("more")} />
                  <OwnerGolfEnquiriesPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "email-centre" ? (
                <div role="tabpanel" aria-label="Email Centre" data-bespoke-owner-panel>
                  <OwnerToolBackBar title="Email Centre" onBack={() => setOwnerToolTab("more")} />
                  <OwnerEmailCentrePanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "belfast-events" ? (
                <div role="tabpanel" aria-label="Belfast events" data-bespoke-owner-panel>
                  <OwnerToolBackBar title="Belfast events" onBack={() => setOwnerToolTab("more")} />
                  <OwnerBelfastEventsPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "event-tours" ? (
                <div role="tabpanel" aria-label="Tour pages" data-bespoke-owner-panel>
                  <OwnerToolBackBar title="Tour pages" onBack={() => setOwnerToolTab("more")} />
                  <OwnerEventToursPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "a2a-quotes" ? (
                <div
                  id="owner-tool-panel-a2a-quotes"
                  role="tabpanel"
                  aria-labelledby="owner-tool-tab-a2a-quotes"
                >
                  <OwnerA2aQuotesPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "personal-quotes" ? (
                <div
                  id="owner-tool-panel-personal-quotes"
                  role="tabpanel"
                  aria-labelledby="owner-tool-tab-personal-quotes"
                >
                  <OwnerPersonalQuotesPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "same-fare" ? (
                <div
                  id="owner-tool-panel-same-fare"
                  role="tabpanel"
                  aria-labelledby="owner-tool-tab-same-fare"
                >
                  <OwnerAmendmentTestPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "jobs" ? (
              <div
                id="owner-tool-panel-jobs"
                role="tabpanel"
                aria-labelledby="owner-tool-tab-jobs"
              >
              <OwnerLiveAvailabilityCard
                ownerKey={savedKey}
                onOpenAvailability={() => setOwnerToolTab("availability")}
              />

              <OwnerPaidBookingsPanel
                ownerKey={savedKey}
                mode="day"
                selectedDate={jobsDay}
                onSelectedDateChange={setJobsDay}
                onQuoteAgain={quoteCustomerAgain}
              />

              <OwnerBookingCalendar
                ownerKey={savedKey}
                selectedDate={jobsDay}
                onSelectDate={(date) => {
                  setJobsDay(date);
                  window.setTimeout(() => {
                    document
                      .getElementById("owner-day-jobs")
                      ?.scrollIntoView({ behavior: "smooth", block: "start" });
                  }, 50);
                }}
                onSelectJob={(job) => {
                    setCalendarFocusJob(job);
                    setJobs((current) =>
                      current.some((entry) => entry.token === job.token)
                        ? current.map((entry) => (entry.token === job.token ? job : entry))
                        : [...current, job],
                    );
                    setView("date");
                    setSelectedDate(job.tripDate);
                    window.setTimeout(() => {
                      document
                        .getElementById("owner-calendar-selected-journey")
                        ?.scrollIntoView({ behavior: "smooth", block: "start" });
                    }, 50);
                  }}
                  onSelectPaymentRef={(paymentReference) => {
                    const match = jobs.find(
                      (job) => job.paymentReference?.trim() === paymentReference,
                    );
                    if (match) {
                      setCalendarFocusJob(match);
                      setView("date");
                      setSelectedDate(match.tripDate);
                      window.setTimeout(() => {
                        document
                          .getElementById("owner-calendar-selected-journey")
                          ?.scrollIntoView({ behavior: "smooth", block: "start" });
                      }, 50);
                    }
                  }}
                />

              {isOwnerView && calendarFocusJob && savedKey ? (
                <section
                  id="owner-calendar-selected-journey"
                  className="mb-10 scroll-mt-24 rounded-2xl border border-emerald/30 bg-emerald/5 p-4 sm:p-5"
                >
                  <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="text-xs font-semibold uppercase tracking-wider text-emerald">
                        Selected from calendar
                      </p>
                      <h2 className="mt-1 text-lg font-bold text-white">Journey controls</h2>
                      <p className="mt-1 text-sm text-white/60">
                        Same Owner controls as the job list — tracking, arrival, complete, edit,
                        evidence, and refund.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setCalendarFocusJob(null)}
                      className="min-h-11 rounded-xl border border-white/15 px-4 text-sm font-semibold text-white/70 hover:border-white/30"
                    >
                      Close
                    </button>
                  </div>
                  <DriverJobCard
                    job={
                      jobs.find((entry) => entry.token === calendarFocusJob.token) ??
                      calendarFocusJob
                    }
                    driverKey={savedKey}
                    activeToken={activeToken}
                    onSharingChange={setActiveToken}
                    onSessionChange={handleSessionChange}
                    gpsStale={gpsStale}
                    lastGpsAt={lastGpsAt}
                    onRefunded={(token, refundAmount) => {
                      setJobs((current) =>
                        current.map((entry) =>
                          entry.token === token
                            ? {
                                ...entry,
                                bookingStatus: "refunded",
                                refundAmountLabel: refundAmount ?? entry.refundAmountLabel,
                              }
                            : entry,
                        ),
                      );
                      setCalendarFocusJob((current) =>
                        current && current.token === token
                          ? {
                              ...current,
                              bookingStatus: "refunded",
                              refundAmountLabel: refundAmount ?? current.refundAmountLabel,
                            }
                          : current,
                      );
                    }}
                    onUpdated={(nextJob) => {
                      handleJobUpdated(nextJob);
                      setCalendarFocusJob(nextJob);
                    }}
                    onAssignmentUpdated={(nextJob) => {
                      handleAssignmentUpdated(nextJob);
                      setCalendarFocusJob(nextJob);
                    }}
                    onRefreshJob={calendarFocusJob.isAirportPickup ? () => void loadJobs(savedKey) : undefined}
                    refreshingJob={loading}
                    isOwner={isOwnerView}
                    availableDrivers={availableDrivers}
                  />
                </section>
              ) : null}
              </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "past" ? (
                <div id="owner-tool-panel-past" role="tabpanel" aria-labelledby="owner-tool-tab-past">
                  <OwnerPaidBookingsPanel ownerKey={savedKey} mode="past" onQuoteAgain={quoteCustomerAgain} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "more" ? (
                <>
                  <OwnerDashboardMoreMenu onChange={setOwnerToolTab} />
                  {isOwnerPortal ? (
                    <button
                      type="button"
                      onClick={() => chooseOwnerUi("mobile")}
                      className="mt-4 flex min-h-12 w-full items-center justify-between rounded-2xl border border-emerald/40 bg-emerald/10 px-4 text-left text-sm font-semibold text-white"
                      data-owner-try-mobile
                    >
                      <span>Try the new mobile dashboard</span>
                      <span aria-hidden="true">›</span>
                    </button>
                  ) : null}
                </>
              ) : null}

              {/* Driver name board: owner-verified only, no public route, name never leaves the device. */}
              {isOwnerView && savedKey && ownerToolTab === "name-board" ? (
                <div id="owner-tool-panel-name-board" role="tabpanel" aria-label="Name Board">
                  <OwnerToolBackBar
                    title="Name Board"
                    backLabel={nameBoardReturnTab === "more" ? "More" : "Back"}
                    onBack={() => setOwnerToolTab(nameBoardReturnTab)}
                  />
                  <NameBoardPanel prefill={nameBoardPrefill} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "money" ? (
                <div id="owner-tool-panel-money">
                  <OwnerToolBackBar title="Money" onBack={() => setOwnerToolTab("more")} />
                  <OwnerFinancialSummaryPanel ownerKey={savedKey} />
                  <OwnerDriverPaymentsPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "tap-scan" ? (
                <div id="owner-tool-panel-tap-scan">
                  <OwnerToolBackBar title="Tap & Scan" onBack={() => setOwnerToolTab("more")} />
                  <OwnerTapScanPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "requests" ? (
                <div id="owner-tool-panel-requests">
                  <OwnerToolBackBar title="Requests" onBack={() => setOwnerToolTab("more")} />
                  <OwnerShortNoticePanel
                    ownerKey={savedKey}
                    section="requests"
                    onManageAvailability={() => setOwnerToolTab("availability")}
                  />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "enquiries" ? (
                <div id="owner-tool-panel-enquiries">
                  <OwnerToolBackBar title="Enquiries" onBack={() => setOwnerToolTab("more")} />
                  <OwnerBookingJobsPanel ownerKey={savedKey} />
                </div>
              ) : null}

              {isOwnerView && savedKey && ownerToolTab === "admin" ? (
                <div id="owner-tool-panel-admin">
                  <OwnerToolBackBar title="Job admin" onBack={() => setOwnerToolTab("more")} />
                  <OwnerPaidBookingsPanel ownerKey={savedKey} mode="admin" />
                </div>
              ) : null}

              {/* Assigned drivers: name board opened from one of their accepted airport jobs. */}
              {savedKey && !isOwnerView && driverNameBoardOpen ? (
                <div id="driver-name-board" className="mb-8">
                  <button
                    type="button"
                    onClick={() => setDriverNameBoardOpen(false)}
                    className="mb-4 min-h-11 rounded-xl border border-white/15 px-4 text-sm font-semibold text-white"
                  >
                    Close name board
                  </button>
                  <NameBoardPanel prefill={nameBoardPrefill} />
                </div>
              ) : null}

              {/*
                Tracking job list:
                - Drivers always see it
                - Owners open it from More → Tracking
                - Customer website live-tracking UI stays soft-hidden via liveDriverTracking
              */}
              {savedKey && (!isOwnerView || ownerToolTab === "tracking") ? (
              <div id={isOwnerView ? "owner-tool-panel-tracking" : undefined}>
              {activeToken && SERVICE_FLAGS.liveDriverTracking && <p role="status" className="mb-4 rounded-xl border border-emerald/30 bg-emerald/10 p-4 text-sm text-white">{gpsStale ? "GPS upload is not confirmed. Check location permission and your connection." : lastGpsAt ? "GPS received by the tracking server." : "Waiting for the first GPS upload — allow precise location."} Keep this page open for live tracking. Phone locking and switching apps may pause updates.</p>}
              {isOwnerView ? (
                <OwnerToolBackBar title="Tracking" onBack={() => setOwnerToolTab("more")} />
              ) : null}
              {isOwnerView && !SERVICE_FLAGS.liveDriverTracking ? (
                <div className="mb-4">
                  <p className="text-xs font-semibold uppercase tracking-wider text-emerald">
                    Paid jobs coming up
                  </p>
                  <p className="mt-1 text-sm text-white/60">
                    Use Driver on the way and Arrived at Pickup for customer updates. Website live
                    tracking links stay retired.
                  </p>
                </div>
              ) : null}
              <div className="mb-6 flex flex-wrap gap-2">
                {([
                  ["today", "Today"],
                  ["upcoming", "Upcoming"],
                  ...(viewRole === "driver" ? ([["past", "Past jobs"]] as const) : []),
                  ["date", "Pick date"],
                ] as ReadonlyArray<readonly [DashboardView, string]>).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => {
                      setView(value);
                      if (value === "today") {
                        setSelectedDate(today);
                      }
                    }}
                    className={`rounded-full px-4 py-2 text-sm font-semibold transition-colors ${
                      view === value
                        ? "bg-emerald text-navy"
                        : "border border-white/15 text-white/75 hover:border-white/30"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {view === "date" && (
                <div className="mb-6 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => setSelectedDate((current) => shiftLondonDate(current, -1))}
                    className="rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:border-white/30"
                  >
                    Previous day
                  </button>
                  <input
                    type="date"
                    value={selectedDate}
                    onChange={(event) => setSelectedDate(event.target.value)}
                    className="rounded-xl border border-white/15 bg-navy px-4 py-2.5 text-white outline-none focus:border-emerald"
                  />
                  <button
                    type="button"
                    onClick={() => setSelectedDate((current) => shiftLondonDate(current, 1))}
                    className="rounded-xl border border-white/15 px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:border-white/30"
                  >
                    Next day
                  </button>
                </div>
              )}

              {view === "past" && (
                <p className="mb-4 text-sm text-white/60">
                  Your jobs from the last 120 days, most recent first.
                </p>
              )}

              {view !== "upcoming" && view !== "past" && (
                <p className="mb-4 text-sm text-white/60">
                  Showing bookings for {formatDateHeading(view === "today" ? today : selectedDate)}
                </p>
              )}

              {loading && (
                <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-8 text-white/70">
                  Loading bookings…
                </div>
              )}

              {driversUnconfirmed && !error && (
                <div role="status" className="mb-4 rounded-2xl p-4 text-sm font-semibold" style={{ background: "#fff4d6", color: "#5c3b00", WebkitTextFillColor: "#5c3b00", border: "1px solid #d99a00" }}>
                  {ASSIGNMENTS_UNCONFIRMED}
                </div>
              )}

              {error && (
                <div className="rounded-2xl border border-red-400/30 bg-red-500/10 p-6 text-red-100">
                  {error}
                </div>
              )}

              {!loading && !error && activeVisibleJobs.length === 0 && pendingJobs.length === 0 && (
                <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-8 text-white/70">
                  {viewRole === "driver"
                    ? view === "upcoming"
                      ? "No jobs assigned to you in the next 60 days. When the owner assigns a job, it will appear at the top for you to accept."
                      : view === "past"
                        ? "No past jobs in the last 120 days."
                        : "No jobs assigned to you for this date yet."
                    : view === "upcoming"
                      ? "No unfinished paid bookings with tracking in the next 60 days."
                      : "No unfinished paid bookings with tracking for this date."}
                </div>
              )}

              {pendingJobs.length > 0 && (
                <section className="mb-8 rounded-2xl border border-amber-400/25 bg-amber-500/[0.04] p-4 sm:p-6">
                  <h2 className="mb-2 text-lg font-semibold text-white">
                    {viewRole === "driver" ? "Awaiting your acceptance" : "Awaiting driver acceptance"}
                  </h2>
                  <p className="mb-4 text-sm text-white/60">
                    {viewRole === "driver"
                      ? "Accept or decline at any time. The customer is emailed your first name, mobile and partial reg when you accept."
                      : "These jobs are assigned but not yet accepted by the driver."}
                  </p>
                  <div className="space-y-4">
                    {pendingJobs.map((job) => (
                      <DriverJobCard
                        key={job.token}
                        job={job}
                        driverKey={savedKey}
                        activeToken={activeToken}
                        onSharingChange={setActiveToken}
                        onSessionChange={handleSessionChange}
                        gpsStale={gpsStale}
                        lastGpsAt={lastGpsAt}
                        onRefunded={(token, refundAmount) => {
                          setJobs((current) =>
                            current.map((entry) =>
                              entry.token === token
                                ? {
                                    ...entry,
                                    bookingStatus: "refunded",
                                    refundAmountLabel: refundAmount ?? entry.refundAmountLabel,
                                  }
                                : entry,
                            ),
                          );
                          setPendingJobs((current) =>
                            current.filter((entry) => entry.token !== token),
                          );
                          if (activeToken === token) {
                            setActiveToken(null);
                          }
                        }}
                        onUpdated={handleJobUpdated}
                        onAssignmentUpdated={handleAssignmentUpdated}
                        onRefreshJob={job.isAirportPickup ? refreshJobs : undefined}
                        refreshingJob={loading}
                        highlightPending
                        compactTracking={view === "upcoming"}
                        isOwner={isOwnerView}
                        availableDrivers={availableDrivers}
                      />
                    ))}
                  </div>
                </section>
              )}

              {view === "today" && activeVisibleJobs.length > 0 && (
                <h2 className="mb-4 text-lg font-semibold text-white">Today&apos;s bookings</h2>
              )}

              {view === "upcoming" || view === "past" ? (
                <div className="space-y-8">
                  {isOwnerView
                    ? groupedOwnerSchedule.map((group) => (
                        <section key={group.date} className="space-y-3">
                          <h2 className="text-lg font-semibold text-white">
                            {formatDateHeading(group.date)}
                          </h2>
                          {group.upcoming.length > 0 ? (
                            <div className="space-y-4">
                              <p className="text-xs font-semibold uppercase tracking-wider text-sky-200">
                                Active jobs
                              </p>
                              {group.upcoming.map((job) => (
                                <DriverJobCard
                                  key={job.token}
                                  job={job}
                                  driverKey={savedKey}
                                  activeToken={activeToken}
                                  onSharingChange={setActiveToken}
                                  onSessionChange={handleSessionChange}
                                  gpsStale={gpsStale}
                                  lastGpsAt={lastGpsAt}
                                  onRefunded={(token, refundAmount) => {
                                    setJobs((current) =>
                                      current.map((entry) =>
                                        entry.token === token
                                          ? {
                                              ...entry,
                                              bookingStatus: "refunded",
                                              refundAmountLabel:
                                                refundAmount ?? entry.refundAmountLabel,
                                            }
                                          : entry,
                                      ),
                                    );
                                    if (activeToken === token) {
                                      setActiveToken(null);
                                    }
                                  }}
                                  onUpdated={handleJobUpdated}
                                  onAssignmentUpdated={handleAssignmentUpdated}
                                  onRefreshJob={job.isAirportPickup ? refreshJobs : undefined}
                                  refreshingJob={loading}
                                  compactTracking
                                  isOwner={isOwnerView}
                                  availableDrivers={availableDrivers}
                                />
                              ))}
                            </div>
                          ) : (
                            <p className="text-sm text-white/45">No active jobs for this day.</p>
                          )}
                          {group.completed.length > 0 ? (
                            <div className="rounded-2xl border border-white/10 bg-white/[0.02]">
                              <button
                                type="button"
                                onClick={() => toggleCompletedDay(group.date)}
                                className="flex min-h-11 w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm font-semibold text-white/80"
                                aria-expanded={completedOpenDays[group.date] === true}
                              >
                                <span>Completed jobs ({group.completed.length})</span>
                                <span className="text-emerald" aria-hidden>
                                  {completedOpenDays[group.date] ? "▲" : "▼"}
                                </span>
                              </button>
                              {completedOpenDays[group.date] ? (
                                <div className="space-y-4 border-t border-white/10 px-3 pb-3 pt-3 sm:px-4">
                                  {group.completed.map((job) => (
                                    <DriverJobCard
                                      key={`completed-${job.token}`}
                                      job={job}
                                      driverKey={savedKey}
                                      activeToken={activeToken}
                                      onSharingChange={setActiveToken}
                                      onSessionChange={handleSessionChange}
                                      gpsStale={gpsStale}
                                      lastGpsAt={lastGpsAt}
                                      onRefunded={(token, refundAmount) => {
                                        setJobs((current) =>
                                          current.map((entry) =>
                                            entry.token === token
                                              ? {
                                                  ...entry,
                                                  bookingStatus: "refunded",
                                                  refundAmountLabel:
                                                    refundAmount ?? entry.refundAmountLabel,
                                                }
                                              : entry,
                                          ),
                                        );
                                      }}
                                      onUpdated={handleJobUpdated}
                                      onAssignmentUpdated={handleAssignmentUpdated}
                                      compactTracking
                                      isOwner={isOwnerView}
                                      availableDrivers={availableDrivers}
                                    />
                                  ))}
                                </div>
                              ) : null}
                            </div>
                          ) : null}
                        </section>
                      ))
                    : groupedVisibleUpcoming.map((group) => (
                        <section key={group.date}>
                          <h2 className="mb-4 text-lg font-semibold text-white">
                            {formatDateHeading(group.date)}
                          </h2>
                          <div className="space-y-4">
                            {group.jobs.map((job) => (
                              <DriverJobCard
                                key={job.token}
                                job={job}
                                driverKey={savedKey}
                                activeToken={activeToken}
                                onSharingChange={setActiveToken}
                                onSessionChange={handleSessionChange}
                                gpsStale={gpsStale}
                                lastGpsAt={lastGpsAt}
                                onRefunded={(token, refundAmount) => {
                                  setJobs((current) =>
                                    current.map((entry) =>
                                      entry.token === token
                                        ? {
                                            ...entry,
                                            bookingStatus: "refunded",
                                            refundAmountLabel:
                                              refundAmount ?? entry.refundAmountLabel,
                                          }
                                        : entry,
                                    ),
                                  );
                                  if (activeToken === token) {
                                    setActiveToken(null);
                                  }
                                }}
                                onUpdated={handleJobUpdated}
                                onAssignmentUpdated={handleAssignmentUpdated}
                                onRefreshJob={job.isAirportPickup ? refreshJobs : undefined}
                                refreshingJob={loading}
                                compactTracking
                                isOwner={isOwnerView}
                                availableDrivers={availableDrivers}
                              />
                            ))}
                          </div>
                        </section>
                      ))}
                </div>
              ) : (
                <div className="space-y-4">
                  {activeVisibleJobs.map((job) => (
                    <DriverJobCard
                      key={job.token}
                      job={job}
                      driverKey={savedKey}
                      activeToken={activeToken}
                      onSharingChange={setActiveToken}
                      onSessionChange={handleSessionChange}
                      gpsStale={gpsStale}
                      lastGpsAt={lastGpsAt}
                      onRefunded={(token, refundAmount) => {
                        setJobs((current) =>
                          current.map((entry) =>
                            entry.token === token
                              ? {
                                  ...entry,
                                  bookingStatus: "refunded",
                                  refundAmountLabel: refundAmount ?? entry.refundAmountLabel,
                                }
                              : entry,
                          ),
                        );
                        if (activeToken === token) {
                          setActiveToken(null);
                        }
                      }}
                      onUpdated={handleJobUpdated}
                      onAssignmentUpdated={handleAssignmentUpdated}
                      onRefreshJob={job.isAirportPickup ? refreshJobs : undefined}
                      refreshingJob={loading}
                      isOwner={isOwnerView}
                      availableDrivers={availableDrivers}
                    />
                  ))}
                </div>
              )}

              {isOwnerView && view !== "upcoming" && completedVisibleJobs.length > 0 ? (
                <section className="mt-10 rounded-2xl border border-white/10 bg-white/[0.02] p-4 sm:p-6">
                  <button
                    type="button"
                    onClick={() => toggleCompletedDay(`view:${view}`)}
                    className="flex min-h-11 w-full items-center justify-between gap-3 text-left"
                    aria-expanded={completedOpenDays[`view:${view}`] === true}
                  >
                    <span>
                      <span className="text-lg font-semibold text-white/80">
                        Completed jobs ({completedVisibleJobs.length})
                      </span>
                      <span className="mt-1 block text-sm text-white/45">
                        Finished tracking legs for this view — kept for records and evidence.
                      </span>
                    </span>
                    <span className="text-emerald" aria-hidden>
                      {completedOpenDays[`view:${view}`] ? "▲" : "▼"}
                    </span>
                  </button>
                  {completedOpenDays[`view:${view}`] ? (
                    <div className="mt-4 space-y-4">
                      {completedVisibleJobs.map((job) => (
                        <DriverJobCard
                          key={`completed-${job.token}`}
                          job={job}
                          driverKey={savedKey}
                          activeToken={activeToken}
                          onSharingChange={setActiveToken}
                          onSessionChange={handleSessionChange}
                          gpsStale={gpsStale}
                          lastGpsAt={lastGpsAt}
                          onRefunded={(token, refundAmount) => {
                            setJobs((current) =>
                              current.map((entry) =>
                                entry.token === token
                                  ? {
                                      ...entry,
                                      bookingStatus: "refunded",
                                      refundAmountLabel: refundAmount ?? entry.refundAmountLabel,
                                    }
                                  : entry,
                              ),
                            );
                          }}
                          onUpdated={handleJobUpdated}
                          onAssignmentUpdated={handleAssignmentUpdated}
                          isOwner={isOwnerView}
                          availableDrivers={availableDrivers}
                        />
                      ))}
                    </div>
                  ) : null}
                </section>
              ) : null}
              </div>
              ) : null}

              {/* Owner profile stays off the Jobs screen. Drivers still see their profile here. */}
              {profilePanel && !isOwnerView ? <div className="mt-8">{profilePanel}</div> : null}
              {ownerToolTab === "more" && profilePanel && isOwnerView ? (
                <div className="mt-8">{profilePanel}</div>
              ) : null}
            </>
          )}
        </div>
      </main>
      {mobileLayout ? (
        <BottomNav
          tab={mobileReturnTab}
          inboxCount={0}
          bookingsUrgent={0}
          onChange={(next) => {
            setMobileReturnTab(next);
            setMobileShowingClassic(false);
            window.scrollTo({ top: 0 });
          }}
        />
      ) : (
        <Footer />
      )}
      </div>
    </NameBoardLauncherContext.Provider>
  );
}
