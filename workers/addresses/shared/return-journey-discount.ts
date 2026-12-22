/**
 * Single source of truth for the public-website return-journey discount rate.
 * Used by:
 * - public quote calculator (`point-to-point-premium` / PRICING_CONFIG)
 * - Personal Quote checkout (Worker + shared helpers)
 *
 * Change `shared/return-journey-discount-rate.json` only — both paths pick it up.
 */

import rates from "./return-journey-discount-rate.json";

export const RETURN_JOURNEY_DISCOUNT_RATE = Number(rates.returnJourneyDiscountRate);

/** Preserve existing discounted quotes created before an owner changes the configured rate. */
export const LEGACY_RETURN_JOURNEY_DISCOUNT_RATE = 0.05;

/** Automatic return discount is enabled at the configured public rate. */
export const RETURN_BOOKING_DISCOUNT_RETIRED = false;

/** Rate for a record created before/after the retirement (missing stamp = legacy price). */
export function returnDiscountRateForRecord(record: { returnDiscountRate?: number | null } | null | undefined): number {
  const stamped = Number(record?.returnDiscountRate);
  return Number.isFinite(stamped) && stamped >= 0 && stamped < 1 ? stamped : LEGACY_RETURN_JOURNEY_DISCOUNT_RATE;
}

/** e.g. 0.05 → "5%", 0.10 → "10%" — for customer-facing copy. */
export function formatReturnJourneyDiscountPercent(
  rate: number = RETURN_JOURNEY_DISCOUNT_RATE,
): string {
  const pct = Math.round(Number(rate) * 100);
  if (!Number.isFinite(pct) || pct < 0) {
    return "0%";
  }
  return `${pct}%`;
}

export function getWebsiteReturnJourneyFare(
  oneWayFare: number,
  rate: number = RETURN_JOURNEY_DISCOUNT_RATE,
): number {
  const oneWay = Math.round(Number(oneWayFare) * 100) / 100;
  if (!Number.isFinite(oneWay) || oneWay < 0) {
    return NaN;
  }
  const discountRate = Number.isFinite(rate) ? rate : RETURN_JOURNEY_DISCOUNT_RATE;
  return Math.round(oneWay * 2 * (1 - discountRate) * 100) / 100;
}

/**
 * The same discount when the way there and the way back were each priced as a single journey, because their addresses can
 * differ (Down Royal form, Concerts & Events quotations; owner, 22 Dec 2026). It comes off both vehicle fares together,
 * after every surcharge, and never off airport charges or tolls: exactly what the calculator does for an out-and-back.
 */
export function returnPairDiscountGbp(journeys: ReadonlyArray<{ fareGbp: number; chargesAndTollsGbp: number }>, rate: number): number {
  if (journeys.length !== 2 || !(rate > 0 && rate < 1)) return 0;
  const vehicleFares = journeys.reduce((sum, j) => sum + Math.max(0, j.fareGbp - Math.max(0, j.chargesAndTollsGbp || 0)), 0);
  return Math.round(vehicleFares * rate * 100) / 100;
}
