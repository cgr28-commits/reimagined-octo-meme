/**
 * Worker-only profitability protection.
 *
 * The existing fare engine stays authoritative until a real vehicle MPG is
 * saved. Any routing or calculation failure keeps that existing fare.
 * Public callers receive only the protected customer amounts — never home
 * coordinates, dead-head legs, or the operating base.
 */

import { roundGbp } from "../shared/gbp";
import { postcodeJourneyLegs, type PostcodeJourneyContext } from "../shared/postcode-pricing";
import {
  calculateUniversalJourneyFareGbp,
  calculateUniversalSaloonJourneyFareGbp,
  universalDrivingMilesFromKm,
} from "../shared/universal-distance-pricing";
import {
  dublinAirportJourneyFareGbp,
  ownerPricingEngineOptions,
} from "../shared/owner-pricing-config";
import type { OwnerPricingSettings } from "../shared/owner-pricing-config";
import {
  DEFAULT_MINIMUM_SALOON_ONE_WAY_GBP,
  fuelCostPerMileGbp,
  isProfitabilityProtectionActive,
  type ProfitabilitySettings,
} from "../../../src/lib/owner-profitability-settings";
import type {
  OwnerProfitabilityReport,
  ProfitabilityLegReport,
  ProfitabilityRule,
} from "../../../src/lib/owner-profitability-report";
import {
  applyTripPremium,
  legSchedule,
  type TripSchedule,
} from "../../../src/lib/point-to-point-premium";
import { roadRouteMetrics } from "./resolve-route-metrics";
import { OPERATING_BASE } from "./operating-base";

export type { OwnerProfitabilityReport, ProfitabilityLegReport, ProfitabilityRule };

export type RoutePoint = { lat: number; lng: number };

export type CustomerFareSnapshot = {
  amountGbp: number;
  journeyFareGbp: number;
  airportFixedCostsGbp: number;
  nightWeekendSurchargeGbp: number;
  /** Journey + night + fixed costs for the leg, before airport access and the return discount. */
  outboundOneWayBeforeAccessGbp?: number;
  returnOneWayBeforeAccessGbp?: number;
  outboundFixedGbp?: number;
  returnFixedGbp?: number;
};

type LegMetrics = { distanceKm: number; durationMinutes: number };

const LEG_TTL_MS = 15 * 60 * 1000;
const LEG_CACHE_MAX = 300;
const legCache = new Map<string, { metrics: LegMetrics; storedAt: number }>();
const legInflight = new Map<string, Promise<LegMetrics | null>>();

function roundCoord(value: number): string {
  return value.toFixed(4);
}

function legCacheKey(from: RoutePoint, to: RoutePoint): string {
  return `${roundCoord(from.lat)},${roundCoord(from.lng)}>${roundCoord(to.lat)},${roundCoord(to.lng)}`;
}

function pointsWithinMetres(a: RoutePoint, b: RoutePoint, metres: number): boolean {
  const latMetres = Math.abs(a.lat - b.lat) * 111_000;
  const lngMetres =
    Math.abs(a.lng - b.lng) * 111_000 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(latMetres, lngMetres) <= metres;
}

function logFallback(reason: string): void {
  console.warn(`[profitability] fallback reason=${reason}`);
}

export function roundUpWholePoundGbp(amount: number): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  const cents = Math.round(amount * 100);
  return Math.ceil(cents / 100 - 1e-9);
}

export function profitabilityFloorFromOperations(input: {
  operationalMiles: number;
  operationalMinutes: number;
  settings: ProfitabilitySettings;
}): {
  fuelCostPerMileGbp: number;
  fuelCostGbp: number;
  wearCostGbp: number;
  directJobCostsGbp: number;
  targetTimeEarningsGbp: number;
  floorGbp: number;
} | null {
  const perMile = fuelCostPerMileGbp(
    input.settings.dieselPricePerLitreGbp,
    input.settings.vehicleMpg,
  );
  if (perMile == null || !isProfitabilityProtectionActive(input.settings)) return null;
  const fuelCostGbp = input.operationalMiles * perMile;
  const wearCostGbp = input.operationalMiles * input.settings.wearAllowancePerMileGbp;
  const directJobCostsGbp = fuelCostGbp + wearCostGbp;
  const targetTimeEarningsGbp =
    (input.operationalMinutes / 60) * input.settings.targetHourlyEarningsGbp;
  return {
    fuelCostPerMileGbp: perMile,
    fuelCostGbp,
    wearCostGbp,
    directJobCostsGbp,
    targetTimeEarningsGbp,
    floorGbp: targetTimeEarningsGbp + directJobCostsGbp,
  };
}

export function protectSaloonOneWayFare(input: {
  existingCurveFareGbp: number;
  minimumSaloonFareGbp: number;
  profitabilityFloorGbp: number | null;
  active: boolean;
}): { protectedFareGbp: number; rule: ProfitabilityRule } {
  const curve = Math.round(input.existingCurveFareGbp);
  if (!input.active || input.profitabilityFloorGbp == null || !Number.isFinite(input.profitabilityFloorGbp)) {
    return { protectedFareGbp: curve, rule: "NOT ACTIVE" };
  }
  const minimum = input.minimumSaloonFareGbp;
  const floor = input.profitabilityFloorGbp;
  const candidates: Array<{ rule: ProfitabilityRule; value: number }> = [
    { rule: "EXISTING FARE", value: curve },
    { rule: "MINIMUM FARE", value: minimum },
    { rule: "PROFITABILITY FLOOR", value: floor },
  ];
  const winner = candidates.reduce((best, item) => (item.value > best.value ? item : best));
  return {
    protectedFareGbp: roundUpWholePoundGbp(Math.max(curve, minimum, floor)),
    rule: winner.rule,
  };
}

/** Asks the road router now. Doesn't read or fill the shared cache. */
export async function measureLegAfresh(from: RoutePoint, to: RoutePoint): Promise<LegMetrics | null> {
  const routed = await roadRouteMetrics(from.lat, from.lng, to.lat, to.lng);
  if (!routed || routed.source !== "osrm") return null;
  return { distanceKm: routed.distanceKm, durationMinutes: routed.durationMinutes };
}

export async function fetchCachedLeg(from: RoutePoint, to: RoutePoint): Promise<LegMetrics | null> {
  if (!Number.isFinite(from.lat) || !Number.isFinite(from.lng) || !Number.isFinite(to.lat) || !Number.isFinite(to.lng)) {
    return null;
  }
  if (pointsWithinMetres(from, to, 80)) {
    return { distanceKm: 0, durationMinutes: 0 };
  }
  const key = legCacheKey(from, to);
  const cached = legCache.get(key);
  const now = Date.now();
  if (cached && now - cached.storedAt < LEG_TTL_MS) {
    return cached.metrics;
  }
  const pending = legInflight.get(key);
  if (pending) return pending;
  const request = (async () => {
    const metrics = await measureLegAfresh(from, to);
    if (!metrics) return null;
    legCache.set(key, { metrics, storedAt: Date.now() });
    if (legCache.size > LEG_CACHE_MAX) {
      const oldest = legCache.keys().next().value;
      if (oldest) legCache.delete(oldest);
    }
    return metrics;
  })();
  legInflight.set(key, request);
  try {
    return await request;
  } finally {
    legInflight.delete(key);
  }
}

export async function measureOperationalJob(input: {
  pickup: RoutePoint;
  dropoff: RoutePoint;
  passenger: LegMetrics;
}): Promise<{ operationalMiles: number; operationalMinutes: number } | null> {
  // Independent legs run together and are shared by concurrent vehicle quotes.
  const [toPickup, toBase] = await Promise.all([
    fetchCachedLeg(OPERATING_BASE, input.pickup),
    fetchCachedLeg(input.dropoff, OPERATING_BASE),
  ]);
  if (!toPickup || !toBase) return null;
  const distanceKm = toPickup.distanceKm + input.passenger.distanceKm + toBase.distanceKm;
  const durationMinutes =
    toPickup.durationMinutes + input.passenger.durationMinutes + toBase.durationMinutes;
  if (!Number.isFinite(distanceKm) || !Number.isFinite(durationMinutes) || distanceKm < 0) {
    return null;
  }
  return {
    operationalMiles: universalDrivingMilesFromKm(distanceKm),
    operationalMinutes: durationMinutes,
  };
}

function readProfitability(
  pricing: OwnerPricingSettings | (OwnerPricingSettings & { profitability?: ProfitabilitySettings | null }) | null,
): ProfitabilitySettings | null {
  if (!pricing || !("profitability" in pricing)) return null;
  return pricing.profitability ?? null;
}

function finitePoint(point: RoutePoint | null | undefined): RoutePoint | null {
  if (!point) return null;
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng)) return null;
  if (Math.abs(point.lat) > 90 || Math.abs(point.lng) > 180) return null;
  return { lat: point.lat, lng: point.lng };
}

function vehicleFareFromProtectedSaloon(
  protectedSaloonGbp: number,
  vehicleType: string,
  pricing: OwnerPricingSettings | null | undefined,
): number {
  const options = ownerPricingEngineOptions(pricing);
  return calculateUniversalJourneyFareGbp(0, vehicleType, {
    saloonFareGbp: protectedSaloonGbp,
    estatePremiumGbp: options.estatePremiumGbp,
    minibusMultiplier: options.minibusMultiplier,
    executiveMultiplier: options.executiveMultiplier,
  }).journeyFareGbp;
}

export async function applyProfitabilityProtection(input: {
  postcodeContext?: PostcodeJourneyContext;
  pricing: OwnerPricingSettings | (OwnerPricingSettings & { profitability?: ProfitabilitySettings | null }) | null;
  vehicleType: string;
  routeMetrics: LegMetrics;
  pickup: RoutePoint | null;
  dropoff: RoutePoint | null;
  returnJourney: boolean;
  /** True when the transfer is to or from Dublin Airport. */
  dublinAirportJourney?: boolean;
  bfsAirportJourney?: boolean;
  schedule: TripSchedule;
  existing: CustomerFareSnapshot;
}): Promise<CustomerFareSnapshot & { applied: boolean; fallbackReason: string | null }> {
  // Owner policy: earnings targets and dead miles are internal analysis only.
  // Keep this compatibility boundary so every existing quote/payment caller is
  // safe in both mileage and legacy modes. Do not route or reprice here.
  return { ...input.existing, applied: false, fallbackReason: "analysis_only" };
}

function emptyLeg(input: {
  passengerMiles: number;
  passengerMinutes: number;
  curve: number;
  vehicle: number;
  minimum: number;
  surcharge: number;
  rule: ProfitabilityRule;
}): ProfitabilityLegReport {
  return {
    passengerMiles: input.passengerMiles,
    passengerMinutes: input.passengerMinutes,
    operationalMiles: null,
    operationalMinutes: null,
    existingCurveFareGbp: input.curve,
    existingVehicleFareGbp: input.vehicle,
    minimumSaloonFareGbp: input.minimum,
    fuelCostPerMileGbp: null,
    fuelCostGbp: null,
    wearCostGbp: null,
    targetTimeEarningsGbp: null,
    profitabilityFloorGbp: null,
    protectedSaloonFareGbp: null,
    protectedVehicleFareGbp: null,
    nightWeekendSurchargeGbp: input.surcharge,
    rule: input.rule,
  };
}

export async function buildOwnerProfitabilityReport(input: {
  pricing: OwnerPricingSettings & { profitability?: ProfitabilitySettings | null };
  vehicleType: string;
  routeMetrics: LegMetrics;
  pickup: RoutePoint | null;
  dropoff: RoutePoint | null;
  returnJourney: boolean;
  schedule: TripSchedule;
  existing: CustomerFareSnapshot;
  expressFeeGbp: number;
}): Promise<OwnerProfitabilityReport> {
  const settings = readProfitability(input.pricing);
  const active = isProfitabilityProtectionActive(settings);
  const roadMiles = universalDrivingMilesFromKm(input.routeMetrics.distanceKm);
  const passengerMiles = Math.round(roadMiles * 10) / 10;
  const passengerMinutes = Math.round(input.routeMetrics.durationMinutes);
  const saloonCurve = calculateUniversalSaloonJourneyFareGbp(roadMiles, {
    formula: input.pricing.saloonFormula,
    minimumGbp: input.pricing.saloon.minimumFareGbp,
    floorMiles: input.pricing.saloon.floorMiles,
    knots: input.pricing.saloon.knots.map((knot) => [knot.miles, knot.fareGbp] as const),
  });
  const existingVehicle = calculateUniversalJourneyFareGbp(roadMiles, input.vehicleType, {
    estatePremiumGbp: ownerPricingEngineOptions(input.pricing).estatePremiumGbp,
    minibusMultiplier: ownerPricingEngineOptions(input.pricing).minibusMultiplier,
    executiveMultiplier: ownerPricingEngineOptions(input.pricing).executiveMultiplier,
    saloonFormula: input.pricing.saloonFormula,
    saloonMinimumGbp: input.pricing.saloon.minimumFareGbp,
    saloonFloorMiles: input.pricing.saloon.floorMiles,
    saloonKnots: input.pricing.saloon.knots.map((knot) => [knot.miles, knot.fareGbp] as const),
  }).journeyFareGbp;
  const minimum = settings?.minimumSaloonOneWayGbp ?? DEFAULT_MINIMUM_SALOON_ONE_WAY_GBP;
  const expressFeeGbp = roundGbp(input.expressFeeGbp);
  const baseReport = (
    outbound: ProfitabilityLegReport,
    returnLeg: ProfitabilityLegReport | null,
    fallbackReason: string | null,
  ): OwnerProfitabilityReport => ({
    protectionActive: false,
    fallbackReason,
    outbound,
    returnLeg,
    airportFixedCostsGbp: roundGbp(input.existing.airportFixedCostsGbp),
    expressFeeGbp,
    existingCustomerFareGbp: roundGbp(input.existing.amountGbp),
    journeyFareGbp: roundGbp(input.existing.journeyFareGbp),
    finalCustomerPriceGbp: roundGbp(input.existing.amountGbp + expressFeeGbp),
    directCostsGbp: null,
    estimatedRemainingAfterDirectCostsGbp: null,
    estimatedEarningsPerHourGbp: null,
  });

  const pickup = finitePoint(input.pickup);
  const dropoff = finitePoint(input.dropoff);
  if (!pickup || !dropoff) {
    return baseReport(
      emptyLeg({
        passengerMiles,
        passengerMinutes,
        curve: saloonCurve,
        vehicle: existingVehicle,
        minimum,
        surcharge: roundGbp(input.existing.nightWeekendSurchargeGbp),
        rule: "NOT ACTIVE",
      }),
      null,
      "missing_coordinates",
    );
  }

  const outboundOps = await measureOperationalJob({
    pickup,
    dropoff,
    passenger: input.routeMetrics,
  });
  const returnOps = input.returnJourney
    ? await measureOperationalJob({
        pickup: dropoff,
        dropoff: pickup,
        passenger: input.routeMetrics,
      })
    : null;
  if (!outboundOps || (input.returnJourney && !returnOps)) {
    return baseReport(
      emptyLeg({
        passengerMiles,
        passengerMinutes,
        curve: saloonCurve,
        vehicle: existingVehicle,
        minimum,
        surcharge: roundGbp(input.existing.nightWeekendSurchargeGbp),
        rule: "NOT ACTIVE",
      }),
      null,
      "positioning_route_failed",
    );
  }

  const describeLeg = (
    ops: { operationalMiles: number; operationalMinutes: number },
    returning: boolean,
  ): ProfitabilityLegReport => {
    const floor = settings
      ? profitabilityFloorFromOperations({ ...ops, settings })
      : null;
    const protectedFare = protectSaloonOneWayFare({
      existingCurveFareGbp: saloonCurve,
      minimumSaloonFareGbp: minimum,
      profitabilityFloorGbp: floor?.floorGbp ?? null,
      active: Boolean(floor),
    });
    const protectedVehicle = floor
      ? vehicleFareFromProtectedSaloon(protectedFare.protectedFareGbp, input.vehicleType, input.pricing)
      : existingVehicle;
    const ratePremium = applyTripPremium(protectedVehicle, legSchedule(input.schedule, returning),
      undefined, { pricing: input.pricing });
    return {
      passengerMiles,
      passengerMinutes,
      operationalMiles: Math.round(ops.operationalMiles * 10) / 10,
      operationalMinutes: Math.round(ops.operationalMinutes),
      existingCurveFareGbp: saloonCurve,
      existingVehicleFareGbp: existingVehicle,
      minimumSaloonFareGbp: minimum,
      fuelCostPerMileGbp: floor ? Math.round(floor.fuelCostPerMileGbp * 10000) / 10000 : null,
      fuelCostGbp: floor ? roundGbp(floor.fuelCostGbp) : null,
      wearCostGbp: floor ? roundGbp(floor.wearCostGbp) : null,
      targetTimeEarningsGbp: floor ? roundGbp(floor.targetTimeEarningsGbp) : null,
      profitabilityFloorGbp: floor ? roundGbp(floor.floorGbp) : null,
      protectedSaloonFareGbp: floor ? protectedFare.protectedFareGbp : null,
      protectedVehicleFareGbp: floor ? protectedVehicle : null,
      nightWeekendSurchargeGbp: roundGbp(ratePremium.premiumAmount),
      rule: floor ? protectedFare.rule : "NOT ACTIVE",
    };
  };

  const outbound = describeLeg(outboundOps, false);
  const returnLeg = returnOps
    ? describeLeg(returnOps, true)
    : null;

  if (!active || !settings) {
    const inactive = baseReport(outbound, returnLeg, "mpg_not_configured");
    inactive.outbound = outbound;
    inactive.returnLeg = returnLeg;
    return inactive;
  }

  const protectedQuote = await applyProfitabilityProtection(input);
  const directOut = outbound.fuelCostGbp != null && outbound.wearCostGbp != null
    ? outbound.fuelCostGbp + outbound.wearCostGbp
    : null;
  const directReturn = returnLeg && returnLeg.fuelCostGbp != null && returnLeg.wearCostGbp != null
    ? returnLeg.fuelCostGbp + returnLeg.wearCostGbp
    : 0;
  const directCostsGbp = directOut == null ? null : roundGbp(directOut + (returnLeg ? directReturn : 0));
  const minutes =
    (outbound.operationalMinutes ?? 0) + (returnLeg?.operationalMinutes ?? 0);
  const remaining =
    directCostsGbp == null ? null : roundGbp(protectedQuote.journeyFareGbp - directCostsGbp);
  const perHour =
    remaining == null || minutes <= 0 ? null : roundGbp(remaining / (minutes / 60));

  return {
    protectionActive: protectedQuote.applied,
    fallbackReason: protectedQuote.applied ? null : protectedQuote.fallbackReason,
    outbound,
    returnLeg,
    airportFixedCostsGbp: protectedQuote.airportFixedCostsGbp,
    expressFeeGbp,
    existingCustomerFareGbp: roundGbp(input.existing.amountGbp),
    journeyFareGbp: protectedQuote.journeyFareGbp,
    finalCustomerPriceGbp: roundGbp(protectedQuote.amountGbp + expressFeeGbp),
    directCostsGbp,
    estimatedRemainingAfterDirectCostsGbp: remaining,
    estimatedEarningsPerHourGbp: perHour,
  };
}
