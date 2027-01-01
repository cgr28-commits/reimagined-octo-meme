/**
 * Turns booking records into what one wearer may see. Runs on the server: a field that is not
 * allowed is never sent, rather than sent and hidden.
 *
 * Counts, revenue, driver whitelisting, journey steps, Wi-Fi eligibility and Smart Journey pricing
 * all come from the existing shared/ modules, so the glasses cannot disagree with the dashboard.
 */
import { assignedDriverMatchesIdentity, jobVisibleToPortalDriver, sequentialDriverJourneyActions } from "../../../../shared/driver-portal-access";
import { sanitizeJobForDriver } from "../../../../shared/driver-job-sanitize";
import {
  expandOwnerPaidBookingLegs,
  formatOwnerOpsMoney,
  ownerOpsCompletionDay,
  selectAwaitingPaymentItems,
  selectJobsForDate,
  type OwnerOpsBookingJob,
  type OwnerOpsPaidBooking,
} from "../../../../shared/owner-dashboard-ops";
import { londonMonthRangeContaining, londonWeekRangeContaining } from "../../../../shared/owner-financial-summary";
import { priceSmartJourneyLeg, type SjLegFare, type SjPricingSettings } from "../../../../shared/smart-journey-pricing";
import type { SjMatch } from "../../../../shared/smart-journey-match";
import { tapWifiCollectedStepEnabled, type TapWifiOwnerSettings } from "../../../../shared/tap-wifi";
import { JOURNEY_STATUS_LABELS, type JourneyStatus } from "../../../../shared/tracking";
import { addDaysYmd, isOwnerOperationalTestBooking, londonYmd } from "../../../../shared/upcoming-jobs";
import {
  DRIVER_ACTION_LABELS,
  type AlertKind,
  type AlertView,
  type DriverAction,
  type JourneyView,
  type MoneyView,
  type Section,
  type SmartMatchView,
  type Snapshot,
} from "./contract";
import type { GlassesSettings } from "./settings";
import type { Wearer } from "./sessions";

/** One confirmed journey leg, as Stage 4 will load it from the tracking job + paid booking. */
export type SourceJourney = {
  id: string;
  customerReference: string;
  customerName: string;
  customerMobile?: string;
  customerEmail?: string;
  paymentReference?: string;
  collectAt: string;
  pickupLabel: string;
  pickupArea: string;
  dropoffLabel: string;
  passengers: number;
  suitcases: number;
  bookedVehicle: string;
  notes: string;
  quotedPrice: string;
  paymentLabel: string;
  driverPayAmount?: string;
  assignmentStatus: "unassigned" | "pending" | "accepted" | "declined";
  assignedDriverProfileKey?: string;
  assignedDriverName?: string;
  journeyStatus: JourneyStatus;
  cancelled?: boolean;
  isRefundTest?: boolean;
  collection?: {
    airport: string;
    flightNumber: string;
    bookedArrival: string | null;
    meetAndGreet: boolean;
    instructions: string;
  };
};

export type SourceAlert = AlertView;
export type SourceMatch = {
  id: string;
  match: Pick<SjMatch, "rating" | "matchType" | "extraMiles" | "extraDrivingMinutes" | "pickupMs" | "provisional" | "discountEligible" | "routesVerified" | "routes">;
  collectFrom: string;
  destination: string;
  fare: SjLegFare;
};

export type SourceData = {
  journeys: SourceJourney[];
  /** null = that list could not be loaded. It must show as a failure, never as £0.00. */
  bookings: OwnerOpsPaidBooking[] | null;
  /** Booking requests still waiting for payment (the dashboard counts these as outstanding). */
  bookingJobs?: OwnerOpsBookingJob[];
  alerts: SourceAlert[] | null;
  smartJourney: { ownerEnabled: boolean; offReason?: string; pricing: SjPricingSettings; matches: SourceMatch[] | null };
  wifi: TapWifiOwnerSettings;
};

export type SnapshotContext = { wearer: Wearer; settings: GlassesSettings; now: Date; writesReleased: boolean; readAt?: Date };

/**
 * The server's own lock on changes from the glasses. It stays false until Stage 6 is approved; the
 * owner's "Read only" switch cannot open it.
 */
export const WRITE_ACTIONS_RELEASED = false;

export function writesAllowed(ctx: Pick<SnapshotContext, "settings" | "writesReleased">): boolean {
  return ctx.writesReleased && ctx.settings.enabled && !ctx.settings.readOnly;
}

const live = (j: SourceJourney) => !j.cancelled && !isOwnerOperationalTestBooking(j);

/** Owners see every journey. Drivers see only journeys offered or assigned to their own profile. */
export function journeyVisibleTo(wearer: Wearer, j: SourceJourney): boolean {
  if (!live(j)) return false;
  if (wearer.role === "owner") return true;
  return jobVisibleToPortalDriver(j, { profileKey: wearer.driverKey, driverName: wearer.name });
}

/** Steps this wearer may take now: their own accepted job, in order, nothing skipped. */
export function controlsFor(wearer: Wearer, j: SourceJourney, wifi: TapWifiOwnerSettings): DriverAction[] {
  if (j.assignmentStatus !== "accepted" || !assignedDriverMatchesIdentity(j, { profileKey: wearer.driverKey, driverName: wearer.name })) return [];
  const steps = sequentialDriverJourneyActions(j.journeyStatus, { customerCollectedStep: tapWifiCollectedStepEnabled(wifi, j) });
  // Offer the next step only. A second button next to it would invite the wrong pinch.
  return (steps as string[]).filter((s): s is DriverAction => s in DRIVER_ACTION_LABELS).slice(0, 1);
}

export function viewJourney(j: SourceJourney, ctx: SnapshotContext, wifi: TapWifiOwnerSettings): JourneyView {
  const driver = ctx.wearer.role === "driver";
  // Drivers go through the driver portal's own whitelist first; anything it drops cannot appear below.
  const s = (driver ? sanitizeJobForDriver(j as unknown as Record<string, unknown>) : j) as Partial<SourceJourney>;
  const details = ctx.settings.showCustomerDetails;
  const wifiStep = tapWifiCollectedStepEnabled(wifi, j) && assignedDriverMatchesIdentity(j, { profileKey: ctx.wearer.driverKey });
  return {
    id: j.id,
    reference: j.customerReference,
    passengerName: details ? (s.customerName ?? null) : null,
    collectAt: j.collectAt,
    collectFrom: details ? (s.pickupLabel ?? "") : j.pickupArea,
    collectArea: j.pickupArea,
    destination: details ? (s.dropoffLabel ?? "") : "Hidden in settings",
    passengers: s.passengers ?? 0,
    suitcases: s.suitcases ?? 0,
    vehicle: s.bookedVehicle ?? "",
    status: j.journeyStatus,
    statusLabel: j.journeyStatus === "idle" ? "Not started" : JOURNEY_STATUS_LABELS[j.journeyStatus],
    fare: !driver && ctx.settings.showFinancials ? { amount: s.quotedPrice ?? "", payment: s.paymentLabel ?? "" } : null,
    driverPay: driver ? (s.driverPayAmount ?? null) : null,
    instructions: details ? (s.notes ?? "") : "",
    driverName: driver ? null : (j.assignedDriverName ?? null),
    collection: j.collection ? { ...j.collection } : null,
    controls: controlsFor(ctx.wearer, j, wifi).map((action) => ({ action, label: DRIVER_ACTION_LABELS[action] })),
    wifiNote: wifiStep
      ? `Guest Wi-Fi invitation goes by ${wifi.invite.channel} ${wifi.invite.delayMinutes} min after Customer collected`
      : null,
  };
}

export function moneySection(bookings: OwnerOpsPaidBooking[] | null, ctx: SnapshotContext, bookingJobs: OwnerOpsBookingJob[] = []): Section<MoneyView> {
  if (ctx.wearer.role !== "owner") return { state: "off", reason: "Owner only" };
  if (!ctx.settings.showFinancials) return { state: "off", reason: "Financial information is switched off" };
  if (!bookings) return { state: "failed" };
  const genuine = bookings.filter((b) => !isOwnerOperationalTestBooking(b));
  const today = londonYmd(ctx.now);
  const legs = genuine.flatMap(expandOwnerPaidBookingLegs);
  // Same rule as the dashboard's buildOwnerOperationalMetrics (the tests compare the two). That
  // function also walks every day of the year, which is too slow to run on each glasses refresh.
  const done = legs.filter((l) => l.completed && !l.cancelled).map((l) => ({ day: ownerOpsCompletionDay(l), fare: Number(l.fareGbp) || 0 }));
  const period = ({ fromDay, toDay }: { fromDay: string; toDay: string }) => {
    const inside = done.filter((l) => l.day >= fromDay && l.day <= toDay);
    return { revenue: formatOwnerOpsMoney(inside.reduce((sum, l) => sum + l.fare, 0)), jobs: inside.length };
  };
  const [day, week, month] = [{ fromDay: today, toDay: today }, londonWeekRangeContaining(today), londonMonthRangeContaining(today)].map(period);
  const tomorrow = selectJobsForDate(legs, addDaysYmd(today, 1)).filter((l) => !l.awaitingPayment);
  const owed = selectAwaitingPaymentItems({ paidBookings: genuine, bookingJobs, today });
  const price = (label: string | null | undefined) => {
    const n = Number(String(label ?? "").replace(/[£,\s]/g, "") || NaN);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const owedAmounts = owed.map((o) =>
    o.source === "paid" ? genuine.find((b) => b.paymentReference === o.id)?.amount : price(bookingJobs.find((j) => j.id === o.id)?.quotedPrice),
  );
  return {
    state: "ok",
    data: {
      today: day.revenue,
      tomorrowConfirmed: formatOwnerOpsMoney(tomorrow.reduce((sum, l) => sum + (l.fareGbp ?? 0), 0)),
      week: week.revenue,
      month: month.revenue,
      outstandingCount: owed.length,
      // Unknown amounts are reported as unknown, not added up as zero.
      outstandingTotal: owedAmounts.every((a) => typeof a === "number")
        ? formatOwnerOpsMoney(owedAmounts.reduce<number>((sum, a) => sum + (a ?? 0), 0))
        : null,
      completed: {
        today: day.jobs,
        week: week.jobs,
        month: month.jobs,
      },
    },
  };
}

export function smartSection(sj: SourceData["smartJourney"], ctx: SnapshotContext): Section<SmartMatchView[]> {
  if (ctx.wearer.role !== "owner") return { state: "off", reason: "Owner only" };
  if (!sj.ownerEnabled) return { state: "off", reason: sj.offReason ?? "Smart Journey is switched off in the dashboard" };
  if (!sj.matches) return { state: "failed" };
  return {
    state: "ok",
    data: sj.matches
      .filter((m) => m.match.rating !== "no_fit")
      .map((m) => {
        const offer = priceSmartJourneyLeg({ settings: sj.pricing, match: m.match, fare: m.fare });
        const r = m.match.routes;
        const money = ctx.settings.showFinancials;
        return {
          id: m.id,
          rating: m.match.rating as "good" | "possible",
          provisional: m.match.provisional,
          collectFrom: m.collectFrom,
          destination: m.destination,
          pickupAt: m.match.pickupMs === null ? null : new Date(m.match.pickupMs).toISOString(),
          extraMiles: m.match.extraMiles,
          extraMinutes: m.match.extraDrivingMinutes,
          emptyMilesSaved: r ? Math.max(0, Math.round(r.withoutPassenger.miles - r.toPickup.miles - r.onward.miles)) : null,
          fare:
            money && offer.offer
              ? {
                  offer: formatOwnerOpsMoney(offer.priceGbp),
                  normal: formatOwnerOpsMoney(offer.normalFareGbp),
                  saving: formatOwnerOpsMoney(offer.savingGbp),
                  percent: offer.savingPercent,
                }
              : null,
          noFareReason: !money ? "Financial information is switched off" : offer.offer ? null : offer.explanation[0],
        };
      }),
  };
}

export function alertsSection(data: SourceData, ctx: SnapshotContext): Section<AlertView[]> {
  if (ctx.wearer.role !== "owner") return { state: "off", reason: "Owner only" };
  if (!data.alerts) return { state: "failed" };
  const unassigned: AlertView[] = data.journeys
    .filter((j) => live(j) && j.journeyStatus !== "completed" && Date.parse(j.collectAt) > ctx.now.getTime())
    .filter((j) => j.assignmentStatus === "unassigned" || j.assignmentStatus === "declined")
    .map((j) => ({
      id: `unassigned-${j.id}`,
      kind: "unassigned" as AlertKind,
      title: `${j.pickupArea} has no driver`,
      detail: `Booking ${j.customerReference}. Assign a driver in the dashboard.`,
      at: ctx.now.toISOString(),
      urgent: Date.parse(j.collectAt) - ctx.now.getTime() < 24 * 60 * 60_000,
      journeyId: j.id,
    }));
  return {
    state: "ok",
    data: [...data.alerts, ...unassigned]
      .filter((a) => ctx.settings.alerts[a.kind])
      .sort((a, b) => Number(b.urgent) - Number(a.urgent) || b.at.localeCompare(a.at))
      .slice(0, 20)
      // Alert text can name a customer, so it follows the same switch.
      .map((a) => (ctx.settings.showCustomerDetails ? a : { ...a, detail: "Open the dashboard for details." })),
  };
}

export function buildSnapshot(data: SourceData, ctx: SnapshotContext): Snapshot {
  const today = londonYmd(ctx.now);
  const mine = data.journeys
    .filter((j) => journeyVisibleTo(ctx.wearer, j))
    .sort((a, b) => a.collectAt.localeCompare(b.collectAt) || a.id.localeCompare(b.id));
  const onToday = mine.filter((j) => londonYmd(new Date(j.collectAt)) === today);
  const open = mine.filter((j) => j.journeyStatus !== "completed");
  // A journey already under way stays "next" until it is completed.
  const next = open.find((j) => londonYmd(new Date(j.collectAt)) >= today) ?? null;
  const tomorrow = addDaysYmd(today, 1);
  const shown = mine.filter((j) => onToday.includes(j) || j === next || (j.collection && open.includes(j) && londonYmd(new Date(j.collectAt)) === tomorrow));
  return {
    version: 1,
    // When the bookings were read, not when this reply was made, so old information looks old.
    generatedAt: (ctx.readAt ?? ctx.now).toISOString(),
    role: ctx.wearer.role,
    wearer: ctx.wearer.name,
    writeEnabled: writesAllowed(ctx),
    refreshSeconds: ctx.settings.refreshSeconds,
    concealAfterSeconds: ctx.settings.concealAfterSeconds,
    todayConfirmed: onToday.length,
    todayRemaining: onToday.filter((j) => j.journeyStatus !== "completed").length,
    nextJourneyId: next?.id ?? null,
    todayJourneyIds: onToday.map((j) => j.id),
    collectionIds: shown.filter((j) => j.collection && j.journeyStatus !== "completed").map((j) => j.id),
    journeys: shown.map((j) => viewJourney(j, ctx, data.wifi)),
    alerts: alertsSection(data, ctx),
    smartJourney: smartSection(data.smartJourney, ctx),
    money: moneySection(data.bookings, ctx, data.bookingJobs),
  };
}
