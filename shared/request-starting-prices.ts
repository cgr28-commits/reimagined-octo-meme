/**
 * "From" prices on the request-only vehicle cards of the quote screen (owner, 30 Dec 2026, #1395).
 *
 * They are starting prices, not a fare for the customer's journey: nothing here is quoted, charged, stored or
 * sent to the Worker, and the owner still confirms each fare by hand.
 *
 *  - Business Class: the Business Class minimum fare in the owner's dashboard, read live, so the two always match.
 *  - 8-Seater Minibus: the owner's own figure. No dashboard setting holds it.
 */
import type { PublicOwnerPricingConfig } from "./owner-pricing-config";

/** Owner, 30 Dec 2026: £70 (replaces £60 from earlier the same day). */
export const EIGHT_SEATER_STARTING_PRICE_GBP = 70;

export type RequestStartingPrices = { executive: number | null; minibus: number | null };

const wholePounds = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.ceil(value) : null;

export function requestStartingPrices(
  pricing: Pick<PublicOwnerPricingConfig, "version" | "executive"> | null | undefined,
  /** What a Saloon costs one way on this journey. A starting price at or below it would mislead, so it is left out. */
  saloonOneWayGbp: number | null | undefined,
): RequestStartingPrices {
  // Version 1 is the built-in defaults: what the page holds until the owner's settings arrive.
  if (!pricing || !(pricing.version > 1)) return { executive: null, minibus: null };
  if (typeof saloonOneWayGbp !== "number" || !(saloonOneWayGbp > 0)) return { executive: null, minibus: null };
  const believable = (gbp: number | null) => (gbp != null && gbp > saloonOneWayGbp ? gbp : null);
  return {
    executive: believable(wholePounds(pricing.executive.minimumFareGbp)),
    minibus: believable(EIGHT_SEATER_STARTING_PRICE_GBP),
  };
}
