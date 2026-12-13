/**
 * Owner-only Empty Legs preview helpers.
 *
 * Read-only table for the Owner Dashboard. Does NOT unlock customer Smart Return, write KV
 * pricing, or change live fares.
 *
 * Diary mode (Phase 0 safety fix, used by the dashboard): the report is given the operating
 * base, so it lists only journeys the car really makes empty. For each booking leg that is
 * the drive from home to the pickup and the drive from the drop-off home, and only when that
 * drive is at least the live Empty Run minimum distance. Direction, distance, time window
 * and any estimated fare follow the live Empty Run rule. A leg already sold at an Empty Run
 * price is shown as filled, and two bookings that follow one another are shown as linked
 * instead of as two empty journeys. Filled and linked legs are left out of the totals.
 *
 * Legacy mode (no base given: older callers and offline tests) keeps the earlier behaviour
 * of listing a return leg and a pre-pickup leg for every long-distance booking, priced with
 * the locked Smart Return engine.
 */

import { getAirportLegFixedCostGbp } from "./airport-fixed-costs";
import {
  DEFAULT_SMART_OPS_CONFIG,
  normalizeSmartOpsConfig,
  SMART_OPS_REASON,
  type SmartOpsConfig,
} from "./smart-ops-config";
import {
  addMinutesToTrip,
  coordsFromAirportHint,
  estimateDurationMinutes,
  isLongDistanceJourney,
  nextAvailableFrom,
  roadMilesEstimate,
  type SmartCoords,
  type SmartOccupiedJob,
} from "./smart-conflict";
import {
  evaluateSmartReturn,
  smartReturnIsReleased,
  type SmartReturnParent,
} from "./smart-return";
import type { SmartShadowRecord } from "./smart-shadow";
import {
  AIRPORT_PICKUP_WAIT_MINUTES,
  discountEmptyRunFare,
  type EmptyRunSettings,
} from "./empty-run-pricing";
import { occupiedJobResource } from "./availability-resource";
import { getServedAirport, matchServedAirportCode } from "./served-airports";
import { parseLondonLocalDateTime } from "./uk-time";
import { resolveSmartOpsPoint } from "./smart-conflict";

/**
 * Approved preview assumptions — simulation only, never persisted to live pricing.
 * Both opportunity types are shown; only post-drop-off can be priced today.
 */
export const EMPTY_LEGS_PREVIEW_ASSUMPTIONS = {
  maxDiscountPercent: 25,
  minAcceptableFareGbp: 185,
  label: "Illustrative preview only — live Smart Return remains OFF",
  noStackWithReturnBookingDiscount: true,
  airportFeesUndiscounted: true,
  estateSupplementUndiscounted: true,
  showPrePickupOpportunities: true,
  pricePrePickupOpportunities: false,
  /** Variable £/mi for empty-leg economics (fuel + wear). Excludes £/hr wage. */
  variableCostPerMileGbp: 0.293,
  /**
   * Reference loaded one-way op-cost rate uses £40/hr — shown only as context.
   * Empty-leg decisions use incremental cost, not this loaded figure.
   */
  loadedHourlyReferenceGbp: 40,
  dieselGbpPerLitre: 2,
  vehicleMpg: 47,
  wearPerMileGbp: 0.1,
} as const;

/** Maximum inclusive calendar span (to − from) allowed for Empty Legs preview queries. */
export const EMPTY_LEGS_PREVIEW_MAX_RANGE_DAYS = 90;

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseYmdUtc(ymd: string): Date | null {
  if (!YMD_RE.test(ymd)) return null;
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return dt;
}

/**
 * Validate Empty Legs preview date range (server + UI).
 * Rejects malformed dates, end before start, and spans over 90 days.
 */
export function validateEmptyLegsPreviewDateRange(
  fromYmd: string,
  toYmd: string,
): { ok: true; fromYmd: string; toYmd: string } | { ok: false; error: string } {
  const from = String(fromYmd || "").trim();
  const to = String(toYmd || "").trim();
  const fromDate = parseYmdUtc(from);
  const toDate = parseYmdUtc(to);
  if (!fromDate || !toDate) {
    return {
      ok: false,
      error: "Choose valid From and To dates (YYYY-MM-DD).",
    };
  }
  if (toDate.getTime() < fromDate.getTime()) {
    return {
      ok: false,
      error: "To date cannot be earlier than From date.",
    };
  }
  const spanDays = Math.round((toDate.getTime() - fromDate.getTime()) / 86_400_000);
  if (spanDays > EMPTY_LEGS_PREVIEW_MAX_RANGE_DAYS) {
    return {
      ok: false,
      error: `Date range cannot exceed ${EMPTY_LEGS_PREVIEW_MAX_RANGE_DAYS} days (selected ${spanDays} days).`,
    };
  }
  return { ok: true, fromYmd: from, toYmd: to };
}

export type EmptyLegOpportunityType = "post_dropoff_return" | "pre_pickup_positioning";

export type EmptyLegOpportunityStatus =
  | "preview_priced"
  | "preview_ineligible"
  | "unsupported_unpriced"
  /** Diary mode: a booking paid at an Empty Run price is recorded against this leg. */
  | "filled"
  /** Diary mode: another booking starts near this leg's far end, so the car may not travel home. */
  | "linked";

/**
 * Empty-leg economics: separate miles already happening from extra passenger cost,
 * and empty-miles-converted from true odometer reduction.
 */
export type EmptyLegEconomics = {
  /** Empty corridor miles that become paid if this match sells. */
  emptyMilesConvertedToPaid: number | null;
  /**
   * Miles removed from the odometer vs a separate empty positioning trip.
   * Pure reverse fills usually 0 — converting empty→paid does not shrink total miles.
   */
  actualMileageEliminated: number | null;
  /** Empty drive that would happen anyway without a passenger. */
  baselineEmptyDriveMiles: number | null;
  /** Extra miles vs the pure reverse / pure positioning path. */
  estimatedDetourMiles: number | null;
  /** Fuel+wear on baseline empty drive (sunk if already committed). No £/hr wage. */
  costsIncurredAnywayGbp: number | null;
  /** Detour fuel+wear + passenger-caused airport fees — decision-relevant. */
  incrementalCostGbp: number | null;
  /** Extra waiting-time cost — null until modelled; never invent a figure. */
  waitingTimeCostGbp: null;
  waitingTimeStatus: "unavailable";
  suggestedRevenueGbp: number | null;
  /** suggestedRevenue − incrementalCost (null when unpriced). */
  contributionVsIncrementalGbp: number | null;
  /** Reference only: fuel+wear+£40/hr on full one-way — not the empty-leg decision basis. */
  loadedOneWayOpCostReferenceGbp: number | null;
  economicsNote: string;
};

export type EmptyLegCorridorDirection =
  | "belfast_to_dublin"
  | "dublin_to_belfast"
  | "other";

export type EmptyLegOpportunity = {
  id: string;
  type: EmptyLegOpportunityType;
  status: EmptyLegOpportunityStatus;
  /** Owner-facing status line (pre-pickup uses the fixed unsupported copy). */
  statusLabel: string;
  parentBookingId: string;
  parentTripDate: string;
  parentTripTime: string;
  parentDirectionLabel: string;
  opportunityDirectionLabel: string;
  /** Filter key for empty-leg opportunity direction. */
  opportunityCorridor: EmptyLegCorridorDirection;
  parentCorridor: EmptyLegCorridorDirection;
  windowStartLocal: string | null;
  windowEndLocal: string | null;
  estimatedDurationMinutes: number | null;
  estimatedEmptyMiles: number | null;
  normalJourneyFareGbp: number | null;
  normalTotalFareGbp: number | null;
  suggestedJourneyFareGbp: number | null;
  suggestedTotalFareGbp: number | null;
  suggestedSavingGbp: number | null;
  /** Customer saving ÷ normal total, percent. Null when unpriced. */
  effectiveDiscountPercent: number | null;
  airportFixedCostsGbp: number;
  estatePremiumGbp: number;
  alignment: number | null;
  deviationMiles: number | null;
  economics: EmptyLegEconomics;
  reason: string;
  liveReleaseOpen: boolean;
  pricingLive: false;
  notes: string;
  /** Diary mode rows only: built from the real drive between home and the booking. */
  diary?: true;
  /** False for filled and linked legs (diary mode). Missing means counted. */
  countedInTotals?: boolean;
  /** Diary mode: the discounted booking recorded against this leg. */
  filledBy?: { reference: string; paidGbp: number | null; savingGbp: number } | null;
  /** Diary mode: the neighbouring booking this leg runs into. */
  linkedTo?: { bookingId: string; reference: string; tripDate: string; tripTime: string; gapMinutes: number; miles: number } | null;
};

/** One booking leg from the diary, with its own fare when it is known (diary mode). */
export type EmptyLegSourceJob = SmartOccupiedJob & {
  /** Total paid for this leg alone. Null when a return booking has no per-leg fares stored. */
  legAmountGbp?: number | null;
  /** Reference shown to the owner (MAT-#### when there is one). */
  reference?: string | null;
};

/** A booking paid at an Empty Run price, as recorded at checkout (diary mode). */
export type EmptyLegDiscountedBooking = {
  reference: string;
  tripDate: string;
  tripTime: string;
  routeLabel: string;
  paidGbp: number | null;
  normalGbp: number;
  savingGbp: number;
  sourceBookingId: string | null;
  direction: "to_parent" | "from_parent" | null;
  channel: string | null;
  recordedAt: string | null;
  /**
   * Whether the booking that created the empty journey is still in the diary. False means it
   * was cancelled or moved after this booking was confirmed: the customer's agreed price
   * stands, and the owner should know. Null when no source was recorded.
   */
  sourceStillInDiary: boolean | null;
};

/** The live Empty Run rule the diary table follows (never the operating base itself). */
export type EmptyLegsLiveRule = {
  enabled: boolean;
  maxDiscountPercent: number;
  minFareGbp: number;
  minEmptyLegMiles: number;
  arrivalBufferMinutes: number;
  maxIdleMinutes: number;
};

/** Two bookings are treated as following one another within these limits (diary mode). */
export const LINKED_BOOKINGS_MAX_MILES = 15;
export const LINKED_BOOKINGS_MAX_GAP_MINUTES = 6 * 60;

export const PRE_PICKUP_STATUS_LABEL =
  "Pre-pickup opportunity — pricing engine not yet available." as const;

export type EmptyLegShadowReasonCount = {
  reason: string;
  count: number;
};

export type EmptyLegsPreviewTotals = {
  upcomingPotential: number;
  postDropoffCount: number;
  prePickupCount: number;
  previewPricedCount: number;
  previewIneligibleCount: number;
  estimatedAdditionalRevenuePotentialGbp: number;
  emptyMilesPotentiallyConvertible: number;
  actualMileagePotentiallyEliminated: number;
  /** Diary mode: legs already sold at an Empty Run price (not counted above). */
  filledCount: number;
  /** Diary mode: legs that run into another booking (not counted above). */
  linkedCount: number;
};

export type EmptyLegsPreviewReport = {
  generatedAt: string;
  assumptions: typeof EMPTY_LEGS_PREVIEW_ASSUMPTIONS;
  liveSmartReturnPricing: boolean;
  liveReturnCorridorMatching: boolean;
  fromYmd: string;
  toYmd: string;
  parentCount: number;
  opportunities: EmptyLegOpportunity[];
  totals: EmptyLegsPreviewTotals;
  shadowReasonCounts: EmptyLegShadowReasonCount[];
  shadowSampleCount: number;
  /** "diary" when built from the real drives between home and each booking. */
  mode: "diary" | "legacy";
  /** Diary mode: the live Empty Run rule the table follows. */
  liveEmptyRun: EmptyLegsLiveRule | null;
  /** Diary mode: bookings in these dates that were paid at an Empty Run price. */
  discountedBookings: EmptyLegDiscountedBooking[];
};

function point(
  explicit: SmartCoords | null | undefined,
  label?: string | null,
  airportCode?: string | null,
): SmartCoords | null {
  if (explicit && Number.isFinite(explicit.lat) && Number.isFinite(explicit.lng)) return explicit;
  return coordsFromAirportHint(label, airportCode);
}

function roundGbp(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundMiles(value: number): number {
  return Math.round(value * 10) / 10;
}

function corridorLabel(fromLabel: string, toLabel: string): string {
  const from = String(fromLabel || "Pickup").trim() || "Pickup";
  const to = String(toLabel || "Drop-off").trim() || "Drop-off";
  return `${from} → ${to}`;
}

export function classifyCorridorDirection(
  fromLabel: string,
  toLabel: string,
  airportCode?: string | null,
): EmptyLegCorridorDirection {
  const from = String(fromLabel || "").toLowerCase();
  const to = String(toLabel || "").toLowerCase();
  const code = String(airportCode || "").toUpperCase();
  const fromDub = /\bdublin\b|\bdub\b/.test(from) || (code === "DUB" && !/\bdublin\b|\bdub\b/.test(to));
  const toDub = /\bdublin\b|\bdub\b/.test(to) || (code === "DUB" && !/\bdublin\b|\bdub\b/.test(from));
  const fromBelfast = /\bbelfast\b|\bbfs\b|\bbhd\b/.test(from);
  const toBelfast = /\bbelfast\b|\bbfs\b|\bbhd\b/.test(to);
  if ((fromBelfast || (!fromDub && toDub)) && toDub) return "belfast_to_dublin";
  if (fromDub && (toBelfast || !toDub)) return "dublin_to_belfast";
  return "other";
}

function shortCorridor(fromLabel: string, toLabel: string, airportCode?: string | null): string {
  const direction = classifyCorridorDirection(fromLabel, toLabel, airportCode);
  if (direction === "dublin_to_belfast") return "Dublin Airport → Greater Belfast";
  if (direction === "belfast_to_dublin") return "Greater Belfast → Dublin Airport";
  return corridorLabel(fromLabel, toLabel);
}

function effectiveDiscountPercent(
  savingGbp: number | null,
  normalTotalFareGbp: number | null,
): number | null {
  if (savingGbp == null || normalTotalFareGbp == null || normalTotalFareGbp <= 0) return null;
  return Math.round((savingGbp / normalTotalFareGbp) * 1000) / 10;
}

export function summariseEmptyLegsTotals(
  opportunities: EmptyLegOpportunity[],
): EmptyLegsPreviewTotals {
  let estimatedAdditionalRevenuePotentialGbp = 0;
  let emptyMilesPotentiallyConvertible = 0;
  let actualMileagePotentiallyEliminated = 0;
  let postDropoffCount = 0;
  let prePickupCount = 0;
  let previewPricedCount = 0;
  let previewIneligibleCount = 0;
  let filledCount = 0;
  let linkedCount = 0;
  let counted = 0;
  for (const item of opportunities) {
    if (item.status === "filled") filledCount += 1;
    if (item.status === "linked") linkedCount += 1;
    // A leg that is already sold, or that runs into the next booking, is not a potential empty journey.
    if (item.countedInTotals === false) continue;
    counted += 1;
    if (item.type === "post_dropoff_return") postDropoffCount += 1;
    if (item.type === "pre_pickup_positioning") prePickupCount += 1;
    if (item.status === "preview_priced") previewPricedCount += 1;
    if (item.status === "preview_ineligible") previewIneligibleCount += 1;
    if (item.economics.contributionVsIncrementalGbp != null) {
      estimatedAdditionalRevenuePotentialGbp += item.economics.contributionVsIncrementalGbp;
    }
    if (item.economics.emptyMilesConvertedToPaid != null) {
      emptyMilesPotentiallyConvertible += item.economics.emptyMilesConvertedToPaid;
    }
    if (item.economics.actualMileageEliminated != null) {
      actualMileagePotentiallyEliminated += item.economics.actualMileageEliminated;
    }
  }
  return {
    upcomingPotential: counted,
    postDropoffCount,
    prePickupCount,
    previewPricedCount,
    previewIneligibleCount,
    estimatedAdditionalRevenuePotentialGbp: roundGbp(estimatedAdditionalRevenuePotentialGbp),
    emptyMilesPotentiallyConvertible: roundMiles(emptyMilesPotentiallyConvertible),
    actualMileagePotentiallyEliminated: roundMiles(actualMileagePotentiallyEliminated),
    filledCount,
    linkedCount,
  };
}

/** Build in-memory preview config. Never save this to KV. */
export function buildEmptyLegsPreviewConfig(liveConfig?: SmartOpsConfig | null): SmartOpsConfig {
  const base = liveConfig ? normalizeSmartOpsConfig(liveConfig) : normalizeSmartOpsConfig(DEFAULT_SMART_OPS_CONFIG);
  return normalizeSmartOpsConfig({
    ...base,
    flags: {
      ...base.flags,
      // Preview evaluation only — does not unlock customer-facing flags in KV.
      smartReturnPricing: true,
      returnCorridorMatching: true,
    },
    smartReturn: {
      ...base.smartReturn,
      maxDiscountPercent: EMPTY_LEGS_PREVIEW_ASSUMPTIONS.maxDiscountPercent,
      minAcceptableFareGbp: EMPTY_LEGS_PREVIEW_ASSUMPTIONS.minAcceptableFareGbp,
      // Price the opportunity for the dashboard even outside the live release window.
      releaseMode: "immediately",
    },
  });
}

export function estimateParentJourneyFareGbp(parent: SmartReturnParent): number | null {
  const amount = Number(parent.amountGbp);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const code = parent.airportCode || null;
  const fixed = getAirportLegFixedCostGbp(code, parent.isFromAirport === true);
  const journey = roundGbp(Math.max(0, amount - fixed));
  return journey > 0 ? journey : null;
}

export function estimateEmptyMilesForParent(parent: SmartReturnParent): number | null {
  const pickup = point(parent.pickup, parent.pickupLabel, parent.airportCode);
  const dropoff = point(parent.dropoff, parent.dropoffLabel, parent.airportCode);
  if (!pickup || !dropoff) return null;
  return roundMiles(roadMilesEstimate(pickup, dropoff));
}

function reverseAirportFixedGbp(parent: SmartReturnParent): number {
  const code = parent.airportCode || null;
  // Reverse of to-airport is from-airport (and vice versa).
  return getAirportLegFixedCostGbp(code, parent.isFromAirport !== true);
}

function variableCostPerMileGbp(): number {
  const fuel =
    (EMPTY_LEGS_PREVIEW_ASSUMPTIONS.dieselGbpPerLitre * 4.54609) /
    EMPTY_LEGS_PREVIEW_ASSUMPTIONS.vehicleMpg;
  return roundGbp(fuel + EMPTY_LEGS_PREVIEW_ASSUMPTIONS.wearPerMileGbp);
}

function loadedOneWayOpCostReferenceGbp(miles: number, durationMinutes: number): number {
  const hourly =
    (Math.max(0, durationMinutes) / 60) * EMPTY_LEGS_PREVIEW_ASSUMPTIONS.loadedHourlyReferenceGbp;
  return roundGbp(miles * variableCostPerMileGbp() + hourly);
}

/**
 * Build empty-leg economics.
 * Post-drop-off: baseline empty return would happen anyway; only detour + passenger airport fees are incremental.
 * Pre-pickup: baseline is unpaid positioning toward the parent pickup; matching engine still unpriced.
 */
export function buildEmptyLegEconomics(input: {
  type: EmptyLegOpportunityType;
  baselineEmptyDriveMiles: number | null;
  estimatedDetourMiles: number | null;
  airportFixedCostsGbp: number;
  suggestedRevenueGbp: number | null;
  durationMinutes: number;
  /** Diary mode: both kinds of leg follow the live Empty Run rule, so both can be costed. */
  diary?: boolean;
}): EmptyLegEconomics {
  const baseline = input.baselineEmptyDriveMiles;
  const detour = Math.max(0, Number(input.estimatedDetourMiles) || 0);
  const rate = variableCostPerMileGbp();
  const costsIncurredAnywayGbp =
    baseline != null ? roundGbp(baseline * rate) : null;
  const detourCost = roundGbp(detour * rate);
  const incrementalCostGbp = roundGbp(detourCost + Math.max(0, input.airportFixedCostsGbp || 0));
  const converted = baseline != null ? roundMiles(baseline) : null;
  // Reverse/positioning fills usually do not shrink total odometer — they convert empty→paid.
  // Detours are tracked separately as estimatedDetourMiles (odometer increase).
  const actualMileageEliminated = baseline == null ? null : 0;
  const revenue = input.suggestedRevenueGbp;
  const priced = revenue != null;
  const incrementalForDecision =
    (input.type === "pre_pickup_positioning" && !input.diary) || !priced ? null : incrementalCostGbp;
  const contribution =
    priced && incrementalForDecision != null
      ? roundGbp(revenue - incrementalForDecision)
      : null;
  const loaded =
    baseline != null
      ? loadedOneWayOpCostReferenceGbp(baseline, input.durationMinutes)
      : null;

  const economicsNote =
    input.type === "post_dropoff_return" || input.diary
      ? "Decision basis = incremental cost (detour fuel/wear + passenger airport fees), not the full loaded £/hr one-way cost. Empty miles converted ≠ mileage eliminated."
      : "Pre-pickup shown for planning (not deferred). Matching/pricing engine not developed — no suggested fare. Miles shown are the empty positioning corridor that could convert later.";

  return {
    emptyMilesConvertedToPaid: converted,
    actualMileageEliminated,
    baselineEmptyDriveMiles: baseline,
    estimatedDetourMiles: baseline == null ? null : roundMiles(detour),
    costsIncurredAnywayGbp,
    incrementalCostGbp: incrementalForDecision,
    waitingTimeCostGbp: null,
    waitingTimeStatus: "unavailable",
    suggestedRevenueGbp: revenue,
    contributionVsIncrementalGbp: contribution,
    loadedOneWayOpCostReferenceGbp: loaded,
    economicsNote,
  };
}

function csvEscape(value: string | number | boolean | null | undefined): string {
  const text = value == null ? "" : String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function emptyLegsPreviewCsv(report: EmptyLegsPreviewReport): string {
  const headers = [
    "id",
    "type",
    "status",
    "statusLabel",
    "parentBookingId",
    "parentTripDate",
    "parentTripTime",
    "parentDirection",
    "parentCorridor",
    "opportunityDirection",
    "opportunityCorridor",
    "windowStartLocal",
    "windowEndLocal",
    "estimatedDurationMinutes",
    "estimatedEmptyMiles",
    "normalJourneyFareGbp",
    "normalTotalFareGbp",
    "suggestedJourneyFareGbp",
    "suggestedTotalFareGbp",
    "suggestedSavingGbp",
    "effectiveDiscountPercent",
    "airportFixedCostsGbp",
    "estatePremiumGbp",
    "alignment",
    "deviationMiles",
    "emptyMilesConvertedToPaid",
    "actualMileageEliminated",
    "baselineEmptyDriveMiles",
    "estimatedDetourMiles",
    "costsIncurredAnywayGbp",
    "incrementalCostGbp",
    "waitingTimeCostGbp",
    "waitingTimeStatus",
    "suggestedRevenueGbp",
    "contributionVsIncrementalGbp",
    "loadedOneWayOpCostReferenceGbp",
    "reason",
    "liveReleaseOpen",
    "pricingLive",
    "notes",
    "countedInTotals",
    "filledByReference",
    "filledPaidGbp",
    "filledSavingGbp",
    "linkedToReference",
  ];
  const rows = report.opportunities.map((item) =>
    [
      item.id,
      item.type,
      item.status,
      item.statusLabel,
      item.parentBookingId,
      item.parentTripDate,
      item.parentTripTime,
      item.parentDirectionLabel,
      item.parentCorridor,
      item.opportunityDirectionLabel,
      item.opportunityCorridor,
      item.windowStartLocal,
      item.windowEndLocal,
      item.estimatedDurationMinutes,
      item.estimatedEmptyMiles,
      item.normalJourneyFareGbp,
      item.normalTotalFareGbp,
      item.suggestedJourneyFareGbp,
      item.suggestedTotalFareGbp,
      item.suggestedSavingGbp,
      item.effectiveDiscountPercent,
      item.airportFixedCostsGbp,
      item.estatePremiumGbp,
      item.alignment,
      item.deviationMiles,
      item.economics.emptyMilesConvertedToPaid,
      item.economics.actualMileageEliminated,
      item.economics.baselineEmptyDriveMiles,
      item.economics.estimatedDetourMiles,
      item.economics.costsIncurredAnywayGbp,
      item.economics.incrementalCostGbp,
      item.economics.waitingTimeCostGbp,
      item.economics.waitingTimeStatus,
      item.economics.suggestedRevenueGbp,
      item.economics.contributionVsIncrementalGbp,
      item.economics.loadedOneWayOpCostReferenceGbp,
      item.reason,
      item.liveReleaseOpen,
      item.pricingLive,
      item.notes,
      item.countedInTotals !== false,
      item.filledBy?.reference,
      item.filledBy?.paidGbp,
      item.filledBy?.savingGbp,
      item.linkedTo?.reference,
    ]
      .map(csvEscape)
      .join(","),
  );
  return [headers.join(","), ...rows].join("\n");
}

export function summariseShadowReturnReasons(
  shadow: SmartShadowRecord[],
): EmptyLegShadowReasonCount[] {
  const counts = new Map<string, number>();
  for (const item of shadow) {
    const reason = String(item.smartReturn?.reason || "UNKNOWN");
    counts.set(reason, (counts.get(reason) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

function buildPostDropoffOpportunity(input: {
  parent: SmartReturnParent;
  previewConfig: SmartOpsConfig;
  liveConfig: SmartOpsConfig;
  now: Date;
  estatePremiumGbp?: number | null;
}): EmptyLegOpportunity {
  const { parent, previewConfig, liveConfig, now } = input;
  const ready = nextAvailableFrom(parent, previewConfig);
  const flex = previewConfig.smartReturn.returnTimeFlexibilityMinutes;
  const windowStart = ready
    ? addMinutesToTrip(ready.local.slice(0, 10), ready.local.slice(11, 16), -flex)
    : null;
  const windowEnd = ready
    ? addMinutesToTrip(ready.local.slice(0, 10), ready.local.slice(11, 16), flex)
    : null;
  const journeyFare = estimateParentJourneyFareGbp(parent);
  const airportFixed = reverseAirportFixedGbp(parent);
  const miles = estimateEmptyMilesForParent(parent);
  const liveReleaseOpen = smartReturnIsReleased(parent, liveConfig, now);

  const baseNotes =
    "Illustrative post-drop-off Smart Return preview. Live customer discounts remain OFF. Airport fees and Estate stay full; no stacking with the 5% return-booking discount.";

  if (!ready || journeyFare == null) {
    const normalTotal = journeyFare != null ? roundGbp(journeyFare + airportFixed) : null;
    return {
      id: `return:${parent.id}`,
      type: "post_dropoff_return",
      status: "preview_ineligible",
      statusLabel: "Preview ineligible — estimate only",
      parentBookingId: parent.id,
      parentTripDate: parent.tripDate,
      parentTripTime: parent.tripTime,
      parentDirectionLabel: shortCorridor(parent.pickupLabel, parent.dropoffLabel, parent.airportCode),
      opportunityDirectionLabel: shortCorridor(
        parent.dropoffLabel,
        parent.pickupLabel,
        parent.airportCode,
      ),
      opportunityCorridor: classifyCorridorDirection(
        parent.dropoffLabel,
        parent.pickupLabel,
        parent.airportCode,
      ),
      parentCorridor: classifyCorridorDirection(
        parent.pickupLabel,
        parent.dropoffLabel,
        parent.airportCode,
      ),
      windowStartLocal: windowStart ? `${windowStart.tripDate}T${windowStart.tripTime}` : null,
      windowEndLocal: windowEnd ? `${windowEnd.tripDate}T${windowEnd.tripTime}` : null,
      estimatedDurationMinutes: estimateDurationMinutes(parent),
      estimatedEmptyMiles: miles,
      normalJourneyFareGbp: journeyFare,
      normalTotalFareGbp: normalTotal,
      suggestedJourneyFareGbp: null,
      suggestedTotalFareGbp: null,
      suggestedSavingGbp: null,
      effectiveDiscountPercent: null,
      airportFixedCostsGbp: airportFixed,
      estatePremiumGbp: 0,
      alignment: null,
      deviationMiles: null,
      economics: buildEmptyLegEconomics({
        type: "post_dropoff_return",
        baselineEmptyDriveMiles: miles,
        estimatedDetourMiles: 0,
        airportFixedCostsGbp: airportFixed,
        suggestedRevenueGbp: null,
        durationMinutes: estimateDurationMinutes(parent),
      }),
      reason:
        journeyFare == null
          ? "PARENT_FARE_UNKNOWN"
          : SMART_OPS_REASON.SMART_RETURN_OUTSIDE_TIME_WINDOW,
      liveReleaseOpen,
      pricingLive: false,
      notes: `${baseNotes} Could not derive a reverse time window or parent journey fare.`,
    };
  }

  const decision = evaluateSmartReturn({
    request: {
      pickupLabel: parent.dropoffLabel,
      dropoffLabel: parent.pickupLabel,
      pickup: parent.dropoff,
      dropoff: parent.pickup,
      tripDate: ready.local.slice(0, 10),
      tripTime: ready.local.slice(11, 16),
      durationMinutes: estimateDurationMinutes(parent),
      airportCode: parent.airportCode,
      isFromAirport: parent.isFromAirport !== true,
      vehicle: parent.vehicle,
      normalJourneyFareGbp: journeyFare,
      airportFixedCostsGbp: airportFixed,
      airportAccessChargeGbp: 0,
    },
    parents: [parent],
    config: previewConfig,
    now,
    forceEnabled: true,
    estatePremiumGbp: input.estatePremiumGbp,
  });

  const priced = decision.eligible && decision.finalSmartFareGbp != null;
  const economics = buildEmptyLegEconomics({
    type: "post_dropoff_return",
    baselineEmptyDriveMiles: miles,
    estimatedDetourMiles: decision.deviationMiles,
    airportFixedCostsGbp: decision.airportFixedCostsGbp,
    suggestedRevenueGbp: priced ? decision.finalSmartFareGbp : null,
    durationMinutes: estimateDurationMinutes(parent),
  });
  const saving = priced ? decision.savingGbp : null;
  return {
    id: `return:${parent.id}`,
    type: "post_dropoff_return",
    status: priced ? "preview_priced" : "preview_ineligible",
    statusLabel: priced
      ? "Preview priced — estimate only"
      : "Preview ineligible — estimate only",
    parentBookingId: parent.id,
    parentTripDate: parent.tripDate,
    parentTripTime: parent.tripTime,
    parentDirectionLabel: shortCorridor(parent.pickupLabel, parent.dropoffLabel, parent.airportCode),
    opportunityDirectionLabel: shortCorridor(
      parent.dropoffLabel,
      parent.pickupLabel,
      parent.airportCode,
    ),
    opportunityCorridor: classifyCorridorDirection(
      parent.dropoffLabel,
      parent.pickupLabel,
      parent.airportCode,
    ),
    parentCorridor: classifyCorridorDirection(
      parent.pickupLabel,
      parent.dropoffLabel,
      parent.airportCode,
    ),
    windowStartLocal: windowStart ? `${windowStart.tripDate}T${windowStart.tripTime}` : null,
    windowEndLocal: windowEnd ? `${windowEnd.tripDate}T${windowEnd.tripTime}` : null,
    estimatedDurationMinutes: estimateDurationMinutes(parent),
    estimatedEmptyMiles: miles,
    normalJourneyFareGbp: decision.normalJourneyFareGbp,
    normalTotalFareGbp: decision.finalNormalFareGbp,
    suggestedJourneyFareGbp: decision.smartJourneyFareGbp,
    suggestedTotalFareGbp: decision.finalSmartFareGbp,
    suggestedSavingGbp: saving,
    effectiveDiscountPercent: effectiveDiscountPercent(saving, decision.finalNormalFareGbp),
    airportFixedCostsGbp: decision.airportFixedCostsGbp,
    estatePremiumGbp: decision.estatePremiumGbp,
    alignment: decision.alignment,
    deviationMiles: decision.deviationMiles,
    economics,
    reason: decision.reason,
    liveReleaseOpen,
    pricingLive: false,
    notes: liveReleaseOpen
      ? `${baseNotes} ${economics.economicsNote}`
      : `${baseNotes} Live release window is not open yet under current owner settings. ${economics.economicsNote}`,
  };
}

function buildPrePickupOpportunity(input: {
  parent: SmartReturnParent;
  previewConfig: SmartOpsConfig;
}): EmptyLegOpportunity {
  const { parent, previewConfig } = input;
  const turnaround = previewConfig.buffers.minTurnaroundMinutes;
  const duration = estimateDurationMinutes(parent);
  const latestFinish = addMinutesToTrip(parent.tripDate, parent.tripTime, -turnaround);
  const windowStart = latestFinish
    ? addMinutesToTrip(latestFinish.tripDate, latestFinish.tripTime, -duration)
    : null;
  const miles = estimateEmptyMilesForParent(parent);
  const economics = buildEmptyLegEconomics({
    type: "pre_pickup_positioning",
    baselineEmptyDriveMiles: miles,
    estimatedDetourMiles: 0,
    airportFixedCostsGbp: 0,
    suggestedRevenueGbp: null,
    durationMinutes: duration,
  });

  const parentCorridor = classifyCorridorDirection(
    parent.pickupLabel,
    parent.dropoffLabel,
    parent.airportCode,
  );
  // Pre-pickup fill travels toward the parent pickup, i.e. same direction as the parent.
  const opportunityCorridor = parentCorridor;
  return {
    id: `positioning:${parent.id}`,
    type: "pre_pickup_positioning",
    status: "unsupported_unpriced",
    statusLabel: PRE_PICKUP_STATUS_LABEL,
    parentBookingId: parent.id,
    parentTripDate: parent.tripDate,
    parentTripTime: parent.tripTime,
    parentDirectionLabel: shortCorridor(parent.pickupLabel, parent.dropoffLabel, parent.airportCode),
    opportunityDirectionLabel: `Toward parent pickup · ${shortCorridor(parent.pickupLabel, parent.dropoffLabel, parent.airportCode)}`,
    opportunityCorridor,
    parentCorridor,
    windowStartLocal: windowStart ? `${windowStart.tripDate}T${windowStart.tripTime}` : null,
    windowEndLocal: latestFinish ? `${latestFinish.tripDate}T${latestFinish.tripTime}` : null,
    estimatedDurationMinutes: duration,
    estimatedEmptyMiles: miles,
    normalJourneyFareGbp: null,
    normalTotalFareGbp: null,
    suggestedJourneyFareGbp: null,
    suggestedTotalFareGbp: null,
    suggestedSavingGbp: null,
    effectiveDiscountPercent: null,
    airportFixedCostsGbp: 0,
    estatePremiumGbp: 0,
    alignment: null,
    deviationMiles: null,
    economics,
    reason: "PRE_PICKUP_MATCHING_UNSUPPORTED",
    liveReleaseOpen: false,
    pricingLive: false,
    notes:
      "Pre-pickup positioning is shown (not deferred) but unsupported/unpriced until its matching engine is developed. Conflict/positioning maths exist for availability only.",
  };
}

/** Airport name for a served airport, otherwise the start of the address (owner view only). */
function diaryPlaceName(label?: string | null): string {
  const text = String(label || "").trim();
  const code = matchServedAirportCode(text);
  if (code) return getServedAirport(code)?.name ?? text;
  if (!text) return "the booking";
  const short = text.split(",").slice(0, 2).join(",").trim();
  return short.length > 48 ? `${short.slice(0, 47)}…` : short;
}

function localStamp(ms: number): string | null {
  if (!Number.isFinite(ms)) return null;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

function wholePounds(value: number): string {
  return `£${Math.round(value * 100) / 100}`;
}

export function emptyLegsLiveRule(settings: EmptyRunSettings): EmptyLegsLiveRule {
  return {
    enabled: settings.enabled === true,
    maxDiscountPercent: settings.maxDiscountPercent,
    minFareGbp: settings.minFareGbp,
    minEmptyLegMiles: settings.minParentDistanceMiles,
    arrivalBufferMinutes: settings.arrivalBufferMinutes,
    maxIdleMinutes: settings.maxIdleMinutes,
  };
}

type DiaryLeg = {
  job: EmptyLegSourceJob;
  startMs: number;
  endMs: number;
  pickup: SmartCoords;
  dropoff: SmartCoords;
  /** Estimated road miles home → pickup and drop-off → home. */
  preMiles: number;
  postMiles: number;
  resource: string;
  previous: DiaryLeg | null;
  next: DiaryLeg | null;
};

function isCancelledJob(job: SmartOccupiedJob): boolean {
  const text = `${job.status ?? ""} ${job.operationalStatus ?? ""}`.toLowerCase();
  return job.cancelled === true || text.includes("cancel") || text.includes("refund");
}

function linkBetween(a: DiaryLeg, b: DiaryLeg): { gapMinutes: number; miles: number } | null {
  const miles = roadMilesEstimate(a.dropoff, b.pickup);
  const gapMinutes = Math.round((b.startMs - a.endMs) / 60_000);
  if (miles > LINKED_BOOKINGS_MAX_MILES) return null;
  if (gapMinutes < -60 || gapMinutes > LINKED_BOOKINGS_MAX_GAP_MINUTES) return null;
  return { gapMinutes, miles: roundMiles(miles) };
}

/**
 * Diary mode: the empty journeys the car really makes, from the same facts the live Empty
 * Run discount uses (home, each booking leg, the owner's distance and time settings).
 * Pure function. The base is used for distances only and is never part of the result.
 */
export function buildDiaryEmptyLegs(input: {
  legs: EmptyLegSourceJob[];
  base: SmartCoords;
  settings: EmptyRunSettings;
  discountedBookings: EmptyLegDiscountedBooking[];
  fromYmd: string;
  toYmd: string;
}): EmptyLegOpportunity[] {
  const { base, settings } = input;

  const diary: DiaryLeg[] = [];
  for (const job of input.legs) {
    if (isCancelledJob(job)) continue;
    // Same points the live discount uses for a diary job.
    const pickup = resolveSmartOpsPoint(job.pickup ?? null, job.pickupLabel, job.isFromAirport ? job.airportCode : null);
    const dropoff = resolveSmartOpsPoint(job.dropoff ?? null, job.dropoffLabel, job.isFromAirport ? null : job.airportCode);
    const start = parseLondonLocalDateTime(job.tripDate, job.tripTime);
    if (!pickup || !dropoff || !start) continue;
    const waitMinutes = job.isFromAirport ? AIRPORT_PICKUP_WAIT_MINUTES : 0;
    diary.push({
      job,
      startMs: start.getTime(),
      endMs: start.getTime() + (estimateDurationMinutes(job) + waitMinutes) * 60_000,
      pickup,
      dropoff,
      preMiles: roadMilesEstimate(base, pickup),
      postMiles: roadMilesEstimate(base, dropoff),
      resource: occupiedJobResource(job),
      previous: null,
      next: null,
    });
  }
  diary.sort((a, b) => a.startMs - b.startMs || a.job.id.localeCompare(b.job.id));
  // Neighbours on the same vehicle, so two bookings that follow one another are seen together.
  const lastByResource = new Map<string, DiaryLeg>();
  for (const leg of diary) {
    const previous = lastByResource.get(leg.resource) ?? null;
    if (previous) {
      leg.previous = previous;
      previous.next = leg;
    }
    lastByResource.set(leg.resource, leg);
  }

  const filled = new Map<string, EmptyLegDiscountedBooking>();
  for (const booking of input.discountedBookings) {
    if (!booking.sourceBookingId || !booking.direction) continue;
    const key = `${booking.direction}:${booking.sourceBookingId}`;
    if (!filled.has(key)) filled.set(key, booking);
  }

  const rows: EmptyLegOpportunity[] = [];
  for (const leg of diary) {
    const { job } = leg;
    if (job.tripDate < input.fromYmd || job.tripDate > input.toYmd) continue;
    const parentDirectionLabel = shortCorridor(job.pickupLabel, job.dropoffLabel, job.airportCode);
    const parentCorridor = classifyCorridorDirection(job.pickupLabel, job.dropoffLabel, job.airportCode);
    const legAmount = Number(job.legAmountGbp);
    const ownFixed = getAirportLegFixedCostGbp(job.airportCode || null, job.isFromAirport === true);
    const ownJourneyFare = Number.isFinite(legAmount) && legAmount > 0 ? roundGbp(Math.max(0, legAmount - ownFixed)) : null;
    const reverseFixed = getAirportLegFixedCostGbp(job.airportCode || null, job.isFromAirport !== true);

    const build = (kind: "pre" | "post"): EmptyLegOpportunity | null => {
      const pre = kind === "pre";
      const miles = pre ? leg.preMiles : leg.postMiles;
      // A drive shorter than the live minimum is not an empty journey worth filling: no row.
      if (!(miles >= settings.minParentDistanceMiles)) return null;
      const type: EmptyLegOpportunityType = pre ? "pre_pickup_positioning" : "post_dropoff_return";
      const far = pre ? diaryPlaceName(job.pickupLabel) : diaryPlaceName(job.dropoffLabel);
      const opportunityDirectionLabel = pre ? `Home → ${far}` : `${far} → Home`;
      const opportunityCorridor = pre
        ? classifyCorridorDirection("Greater Belfast", job.pickupLabel, job.isFromAirport ? job.airportCode : null)
        : classifyCorridorDirection(job.dropoffLabel, "Greater Belfast", job.isFromAirport ? null : job.airportCode);
      const duration = estimateDurationMinutes(pre ? { pickup: base, dropoff: leg.pickup } : { pickup: leg.dropoff, dropoff: base });
      // The same windows the live discount works to, for a passenger travelling the whole way.
      const windowStartMs = pre ? leg.startMs - (settings.maxIdleMinutes + duration) * 60_000 : leg.endMs;
      const windowEndMs = pre
        ? leg.startMs - (settings.arrivalBufferMinutes + duration) * 60_000
        : leg.endMs + settings.maxIdleMinutes * 60_000;
      const roundedMiles = roundMiles(miles);

      // An estimated fare is shown only when this empty drive is the booking's own journey in
      // reverse (the other end of the booking is close to home). Otherwise no fare is invented.
      const otherEndMiles = pre ? leg.postMiles : leg.preMiles;
      const mirrorsBooking = otherEndMiles <= settings.maxPickupFromBaseMiles;
      const normalJourney = mirrorsBooking ? ownJourneyFare : null;
      const normalTotal = normalJourney != null ? roundGbp(normalJourney + reverseFixed) : null;
      const discounted =
        normalJourney != null && normalTotal != null
          ? discountEmptyRunFare(
              { amountGbp: normalTotal, journeyFareGbp: normalJourney, airportFixedCostsGbp: reverseFixed, nightWeekendSurchargeGbp: 0 },
              settings,
            )
          : null;

      const sold = filled.get(`${pre ? "to_parent" : "from_parent"}:${job.id}`) ?? null;
      const neighbour = pre ? leg.previous : leg.next;
      const link = neighbour ? (pre ? linkBetween(neighbour, leg) : linkBetween(leg, neighbour)) : null;

      let status: EmptyLegOpportunityStatus;
      let statusLabel: string;
      let reason: string;
      let notes: string;
      let suggestedTotal: number | null = null;
      let suggestedJourney: number | null = null;
      const ruleText = `${settings.maxDiscountPercent}% off the journey fare, never below ${wholePounds(settings.minFareGbp)} in total`;
      if (sold) {
        status = "filled";
        statusLabel = `Filled by ${sold.reference}`;
        reason = "EMPTY_RUN_BOOKED";
        notes = `Booking ${sold.reference}${sold.paidGbp != null ? ` paid ${wholePounds(sold.paidGbp)}` : ""} at the Empty Run price (saved ${wholePounds(sold.savingGbp)}) and is recorded against this empty journey, so it is no longer counted as empty.`;
      } else if (link && neighbour) {
        const other = String(neighbour.job.reference || neighbour.job.id);
        status = "linked";
        statusLabel = `Linked to ${other}`;
        reason = "LINKED_TO_NEIGHBOURING_BOOKING";
        notes = pre
          ? `May not be an empty journey: booking ${other} ends about ${link.miles} miles from this pickup, ${Math.max(0, link.gapMinutes)} minutes before it. The car is probably already there, so this drive from home is not counted. If you plan to come home in between, it is a real empty journey.`
          : `May not be an empty journey: booking ${other} starts about ${link.miles} miles from this drop-off, ${Math.max(0, link.gapMinutes)} minutes later. The car probably stays for it, so this drive home is not counted. If you plan to come home in between, it is a real empty journey.`;
      } else if (!settings.enabled) {
        status = "preview_ineligible";
        statusLabel = "Discount off";
        reason = "EMPTY_RUN_DISABLED";
        notes = "A real empty journey. No customer is offered a lower price for it while the Empty Run switch is off.";
      } else if (discounted && normalTotal != null) {
        status = "preview_priced";
        statusLabel = "Estimate only";
        reason = "EMPTY_RUN_ESTIMATE";
        suggestedTotal = discounted.amountGbp;
        suggestedJourney = discounted.journeyFareGbp;
        notes = `Estimate from this booking's own fare, as if a customer travelled the whole way: ${ruleText}. The real price is worked out when a customer asks, from their own journey.`;
      } else if (normalTotal != null) {
        status = "preview_ineligible";
        statusLabel = `No discount (${wholePounds(settings.minFareGbp)} floor)`;
        reason = "EMPTY_RUN_AT_FLOOR";
        notes = `A real empty journey, but the estimated standard fare (${wholePounds(normalTotal)}) is not above the ${wholePounds(settings.minFareGbp)} floor, so the live rule gives no discount.`;
      } else {
        status = "unsupported_unpriced";
        statusLabel = "Priced when asked";
        reason = "FARE_NOT_ESTIMATED";
        notes =
          ownJourneyFare == null
            ? `A real empty journey. No estimate is shown because this booking's fare for this leg is not stored separately. Live rule: ${ruleText}.`
            : `A real empty journey. No estimate is shown because it is not this booking's own journey in reverse. Live rule: ${ruleText}.`;
      }
      const counted = status !== "filled" && status !== "linked";
      // A leg that is sold or runs into another booking is not on offer, so no estimate is shown for it.
      const shownNormalJourney = counted ? normalJourney : null;
      const shownNormalTotal = counted ? normalTotal : null;
      const saving = suggestedTotal != null && normalTotal != null ? roundGbp(normalTotal - suggestedTotal) : null;
      const economics = buildEmptyLegEconomics({
        type,
        diary: true,
        baselineEmptyDriveMiles: roundedMiles,
        estimatedDetourMiles: 0,
        airportFixedCostsGbp: shownNormalTotal != null ? reverseFixed : 0,
        suggestedRevenueGbp: suggestedTotal,
        durationMinutes: duration,
      });
      return {
        id: `${pre ? "positioning" : "return"}:${job.id}`,
        type,
        status,
        statusLabel,
        parentBookingId: job.id,
        parentTripDate: job.tripDate,
        parentTripTime: job.tripTime,
        parentDirectionLabel,
        opportunityDirectionLabel,
        opportunityCorridor,
        parentCorridor,
        windowStartLocal: localStamp(windowStartMs),
        windowEndLocal: localStamp(windowEndMs),
        estimatedDurationMinutes: duration,
        estimatedEmptyMiles: roundedMiles,
        normalJourneyFareGbp: shownNormalJourney,
        normalTotalFareGbp: shownNormalTotal,
        suggestedJourneyFareGbp: suggestedJourney,
        suggestedTotalFareGbp: suggestedTotal,
        suggestedSavingGbp: saving,
        effectiveDiscountPercent: effectiveDiscountPercent(saving, normalTotal),
        airportFixedCostsGbp: shownNormalTotal != null ? reverseFixed : 0,
        estatePremiumGbp: 0,
        alignment: null,
        deviationMiles: null,
        economics,
        reason,
        liveReleaseOpen: settings.enabled && counted,
        pricingLive: false,
        notes: `${notes} Distances are estimates (straight line × 1.48).`,
        diary: true,
        countedInTotals: counted,
        filledBy: sold ? { reference: sold.reference, paidGbp: sold.paidGbp, savingGbp: sold.savingGbp } : null,
        linkedTo:
          !sold && link && neighbour
            ? {
                bookingId: neighbour.job.id,
                reference: String(neighbour.job.reference || neighbour.job.id),
                tripDate: neighbour.job.tripDate,
                tripTime: neighbour.job.tripTime,
                gapMinutes: link.gapMinutes,
                miles: link.miles,
              }
            : null,
      };
    };

    const preRow = build("pre");
    if (preRow) rows.push(preRow);
    const postRow = build("post");
    if (postRow) rows.push(postRow);
  }
  return rows;
}

/**
 * Build the read-only Empty Legs preview report from confirmed parents + shadow log.
 * Pure function — no KV writes, no flag unlocks.
 */
export function buildEmptyLegsPreviewReport(input: {
  parents: SmartReturnParent[];
  occupied?: SmartOccupiedJob[];
  liveConfig: SmartOpsConfig;
  shadow?: SmartShadowRecord[];
  fromYmd: string;
  toYmd: string;
  now?: Date;
  /** When true, only long-distance / Dublin-style parents (default true for DUB focus). */
  longDistanceOnly?: boolean;
  /** Owner Dashboard Estate supplement (GBP). */
  estatePremiumGbp?: number | null;
  /**
   * Diary mode (the dashboard): the operating base, every booking leg and the live Empty Run
   * settings. With these the report lists only real empty journeys. The base is used for
   * distances only and never appears in the result.
   */
  base?: SmartCoords | null;
  legs?: EmptyLegSourceJob[];
  emptyRunSettings?: EmptyRunSettings | null;
  /** Bookings paid at an Empty Run price (diary mode). */
  discountedBookings?: EmptyLegDiscountedBooking[];
}): EmptyLegsPreviewReport {
  const now = input.now ?? new Date();
  if (input.base && input.legs && input.emptyRunSettings) {
    const inRange = (input.discountedBookings || []).filter(
      (booking) => booking.tripDate >= input.fromYmd && booking.tripDate <= input.toYmd,
    );
    const liveIds = new Set(input.legs.filter((job) => !isCancelledJob(job)).map((job) => job.id));
    const discountedBookings = inRange
      .map((booking) => ({
        ...booking,
        sourceStillInDiary: booking.sourceBookingId ? liveIds.has(booking.sourceBookingId) : null,
      }))
      .sort((a, b) => `${a.tripDate}T${a.tripTime}`.localeCompare(`${b.tripDate}T${b.tripTime}`));
    const opportunities = buildDiaryEmptyLegs({
      legs: input.legs,
      base: input.base,
      settings: input.emptyRunSettings,
      // Every recorded discount counts as filling its leg, including a booking just outside the dates.
      discountedBookings: input.discountedBookings || [],
      fromYmd: input.fromYmd,
      toYmd: input.toYmd,
    });
    return {
      generatedAt: now.toISOString(),
      assumptions: EMPTY_LEGS_PREVIEW_ASSUMPTIONS,
      liveSmartReturnPricing: input.liveConfig.flags.smartReturnPricing === true,
      liveReturnCorridorMatching: input.liveConfig.flags.returnCorridorMatching === true,
      fromYmd: input.fromYmd,
      toYmd: input.toYmd,
      parentCount: new Set(opportunities.map((item) => item.parentBookingId)).size,
      opportunities,
      totals: summariseEmptyLegsTotals(opportunities),
      shadowReasonCounts: summariseShadowReturnReasons(input.shadow || []),
      shadowSampleCount: (input.shadow || []).length,
      mode: "diary",
      liveEmptyRun: emptyLegsLiveRule(input.emptyRunSettings),
      discountedBookings,
    };
  }
  const previewConfig = buildEmptyLegsPreviewConfig(input.liveConfig);
  const longDistanceOnly = input.longDistanceOnly !== false;
  const parents = input.parents
    .filter((parent) => {
      if (parent.cancelled || parent.operationalStatus === "cancelled") return false;
      if (parent.tripDate < input.fromYmd || parent.tripDate > input.toYmd) return false;
      if (!longDistanceOnly) return true;
      return (
        isLongDistanceJourney(parent) ||
        String(parent.airportCode || "").toUpperCase() === "DUB" ||
        /\bdublin\b|\bdub\b/i.test(`${parent.pickupLabel} ${parent.dropoffLabel}`)
      );
    })
    .slice()
    .sort((a, b) =>
      `${a.tripDate}T${a.tripTime}`.localeCompare(`${b.tripDate}T${b.tripTime}`) ||
      a.id.localeCompare(b.id),
    );

  const opportunities: EmptyLegOpportunity[] = [];
  for (const parent of parents) {
    opportunities.push(
      buildPostDropoffOpportunity({
        parent,
        previewConfig,
        liveConfig: input.liveConfig,
        now,
        estatePremiumGbp: input.estatePremiumGbp,
      }),
    );
    opportunities.push(buildPrePickupOpportunity({ parent, previewConfig }));
  }

  return {
    generatedAt: now.toISOString(),
    assumptions: EMPTY_LEGS_PREVIEW_ASSUMPTIONS,
    liveSmartReturnPricing: input.liveConfig.flags.smartReturnPricing === true,
    liveReturnCorridorMatching: input.liveConfig.flags.returnCorridorMatching === true,
    fromYmd: input.fromYmd,
    toYmd: input.toYmd,
    parentCount: parents.length,
    opportunities,
    totals: summariseEmptyLegsTotals(opportunities),
    shadowReasonCounts: summariseShadowReturnReasons(input.shadow || []),
    shadowSampleCount: (input.shadow || []).length,
    mode: "legacy",
    liveEmptyRun: null,
    discountedBookings: [],
  };
}
