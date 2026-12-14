/**
 * Smart Journey (Stage 2b): what a passenger riding one of the owner's empty drives would pay.
 *
 * Pure rules, no storage and no network. Stage 2b is owner-only: nothing calls this from a
 * customer quote, checkout or message until Stage 2c is approved.
 *
 * How a price is worked out, for one leg:
 *   1. Start from the normal website fare for that leg (the same price the quote tool gives).
 *   2. Take the discount for the kind of fit (full route or partial route), or the owner's
 *      override for that empty drive. Airport charges are never discounted.
 *   3. Never go below the floor, which is the higher of:
 *        - the minimum fare for the vehicle, and
 *        - the extra running cost of the detour + airport charges + the minimum contribution.
 *      An owner override can set its own minimum price for one drive instead.
 *   4. Whole pounds. Never more than the normal fare, never below the extra cost (never at a loss).
 *   5. No offer when the saving would be smaller than the minimum saving, or the match is not a
 *      Good, confirmed, road-checked fit on a drive that can carry a discount.
 *
 * There is no hourly earnings target: only the costs and minimums the owner sets.
 * A Smart Journey price replaces the normal leg price. It never stacks with promo codes or the 5%
 * return discount (Stage 2c offers whichever is lower for the customer, never both).
 */

import { isExecutiveVehicle } from "./executive-vehicle";
import { isPublicMinibusVehicle } from "./owner-pricing-config";
import type { SjMatch } from "./smart-journey-match";

export type SjVehicleClass = "standard" | "estate" | "seven_seater" | "business";
export const SJ_VEHICLE_CLASSES: readonly SjVehicleClass[] = ["standard", "estate", "seven_seater", "business"];
export const SJ_VEHICLE_LABELS: Record<SjVehicleClass, string> = {
  standard: "Standard saloon",
  estate: "Estate",
  seven_seater: "7-Seater",
  business: "Business Class",
};

/** The quote tool's vehicle label → the class used for minimum fares and running costs. */
export function vehicleClassOf(vehicle: string | null | undefined): SjVehicleClass {
  if (isExecutiveVehicle(vehicle)) return "business";
  if (isPublicMinibusVehicle(vehicle)) return "seven_seater";
  if (/estate/i.test(String(vehicle ?? ""))) return "estate";
  return "standard";
}

export type SjPricingSettings = {
  /** Discount off the normal fare when the passenger covers (nearly) the whole empty drive. */
  fullRouteDiscountPercent: number;
  /** Discount when the passenger joins part of the drive (a detour on the way). */
  partialRouteDiscountPercent: number;
  /** No discount, including an override, ever goes above this. */
  maxDiscountPercent: number;
  /** Lowest Smart Journey fare per vehicle (£). */
  minimumFareGbp: Record<SjVehicleClass, number>;
  /** Fuel and wear for each extra mile the detour adds (£ per mile). */
  runningCostPerMileGbp: Record<SjVehicleClass, number>;
  /** What each Smart Journey must add after its extra costs (£). */
  minimumContributionGbp: number;
  /** Below this saving the customer is just offered the normal fare (£). */
  minimumSavingGbp: number;
};

/** Starting values only: every figure is the owner's to change in the dashboard. */
export const DEFAULT_SJ_PRICING_SETTINGS: SjPricingSettings = {
  fullRouteDiscountPercent: 20,
  partialRouteDiscountPercent: 10,
  maxDiscountPercent: 30,
  minimumFareGbp: { standard: 40, estate: 45, seven_seater: 60, business: 70 },
  runningCostPerMileGbp: { standard: 0.25, estate: 0.27, seven_seater: 0.35, business: 0.35 },
  minimumContributionGbp: 15,
  minimumSavingGbp: 5,
};

/** One empty drive's own pricing, set by the owner. */
export type SjPricingOverride = {
  /** Never offer a Smart Journey price on this drive. */
  noOffer?: boolean;
  /** Use this discount on this drive instead of the full/partial route discount (still capped). */
  discountPercent?: number;
  /** This drive's own floor, replacing the vehicle minimum fare and the contribution floor. */
  minimumPriceGbp?: number;
  /** The drive as the owner saw it when setting this (e.g. "Belfast → Newry, Sun 20 Dec 11:00"). */
  label?: string;
  note?: string;
  setAt: string;
};

/**
 * The stable key of an empty drive: the commitment before it and the one after it
 * ("start"/"end" at either end of the diary). The same key Stage 1c uses for the owner's choices,
 * so it survives the diary being rebuilt.
 */
export function driveKeyOf(m: { prevId: string | null; nextId: string | null }): string {
  return `${m.prevId ?? "start"}>${m.nextId ?? "end"}`;
}

/** Commitment ids include booking references and manual occurrences such as "manual:abc@2026-12-17". */
const DRIVE_KEY = /^[^\s>]{1,160}>[^\s>]{1,160}$/;

function num(value: unknown, fallback: number, min: number, max: number, step = 1): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n / step) * step));
}

function money(value: unknown, fallback: number, max: number): number {
  return Math.round(num(value, fallback, 0, max, 0.01) * 100) / 100;
}

/** Owner settings, each clamped to a sensible range. Unknown keys are dropped. */
export function normalizeSjPricingSettings(raw: unknown): SjPricingSettings {
  const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_SJ_PRICING_SETTINGS;
  const perVehicle = (value: unknown, fallback: Record<SjVehicleClass, number>, max: number) => {
    const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
    return Object.fromEntries(SJ_VEHICLE_CLASSES.map((c) => [c, money(v[c], fallback[c], max)])) as Record<SjVehicleClass, number>;
  };
  const maxDiscountPercent = num(s.maxDiscountPercent, d.maxDiscountPercent, 0, 50);
  return {
    fullRouteDiscountPercent: Math.min(maxDiscountPercent, num(s.fullRouteDiscountPercent, d.fullRouteDiscountPercent, 0, 50)),
    partialRouteDiscountPercent: Math.min(maxDiscountPercent, num(s.partialRouteDiscountPercent, d.partialRouteDiscountPercent, 0, 50)),
    maxDiscountPercent,
    minimumFareGbp: perVehicle(s.minimumFareGbp, d.minimumFareGbp, 2000),
    runningCostPerMileGbp: perVehicle(s.runningCostPerMileGbp, d.runningCostPerMileGbp, 5),
    minimumContributionGbp: money(s.minimumContributionGbp, d.minimumContributionGbp, 500),
    minimumSavingGbp: money(s.minimumSavingGbp, d.minimumSavingGbp, 200),
  };
}

/** Validates one override. `clear: true` removes it. */
export function normalizeSjPricingOverride(
  raw: unknown,
  now: Date,
): { ok: true; key: string; override: SjPricingOverride | null } | { ok: false; errors: string[] } {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const key = String(r.driveKey ?? "").trim();
  if (!DRIVE_KEY.test(key)) return { ok: false, errors: ["Say which empty drive this is for."] };
  if (r.clear === true) return { ok: true, key, override: null };
  const errors: string[] = [];
  const o: SjPricingOverride = { setAt: now.toISOString() };
  if (r.noOffer === true) o.noOffer = true;
  if (r.discountPercent !== undefined && r.discountPercent !== null && r.discountPercent !== "") {
    const n = Number(r.discountPercent);
    if (!Number.isFinite(n) || n < 0 || n > 50) errors.push("Discount must be between 0% and 50%.");
    else o.discountPercent = Math.round(n);
  }
  if (r.minimumPriceGbp !== undefined && r.minimumPriceGbp !== null && r.minimumPriceGbp !== "") {
    const n = Number(r.minimumPriceGbp);
    if (!Number.isFinite(n) || n < 0 || n > 2000) errors.push("Minimum price must be between £0 and £2,000.");
    else o.minimumPriceGbp = Math.round(n * 100) / 100;
  }
  const note = typeof r.note === "string" ? r.note.trim().slice(0, 200) : "";
  if (note) o.note = note;
  const label = typeof r.label === "string" ? r.label.trim().slice(0, 160) : "";
  if (label) o.label = label;
  if (!o.noOffer && o.discountPercent === undefined && o.minimumPriceGbp === undefined) {
    errors.push("Choose no offer, a discount or a minimum price (or clear the override).");
  }
  return errors.length ? { ok: false, errors } : { ok: true, key, override: o };
}

export type SjLegFare = {
  /** The normal website price for this one leg, before optional extras (Express, terminal access). */
  normalFareGbp: number;
  /** Airport charges inside that fare: never discounted, and counted as a cost. */
  airportChargesGbp: number;
  vehicle: SjVehicleClass;
};

export type SjPricedOffer = {
  offer: true;
  priceGbp: number;
  normalFareGbp: number;
  savingGbp: number;
  /** Saving as a share of the normal fare, rounded (what the customer sees). */
  savingPercent: number;
  discountPercent: number;
  discountSource: "full_route" | "partial_route" | "override";
  floorGbp: number;
  floorReason: "vehicle_minimum" | "contribution" | "override_minimum";
  /** Decided by the floor rather than the discount. */
  floorApplied: boolean;
  extraCostGbp: number;
  /** Price minus the extra cost of carrying this passenger. */
  contributionGbp: number;
  explanation: string[];
};

export type SjNoOffer = {
  offer: false;
  reason: "not_eligible" | "override_no_offer" | "no_saving" | "bad_fare";
  explanation: string[];
};

const gbp = (n: number) => `£${n.toFixed(2).replace(/\.00$/, "")}`;

/** Whether a match may ever carry a customer price. Only Good, confirmed, road-checked fits. */
export function sjMatchPriceable(match: Pick<SjMatch, "rating" | "discountEligible" | "provisional" | "routesVerified" | "extraMiles">): string | null {
  if (match.rating !== "good") return "only Good fits are priced";
  if (match.provisional) return "rests on an unconfirmed booking";
  if (!match.discountEligible) return "this empty drive cannot carry a discount";
  if (!match.routesVerified) return "route not verified by road";
  if (match.extraMiles === null) return "extra miles unknown";
  return null;
}

export function priceSmartJourneyLeg(input: {
  settings: SjPricingSettings;
  match: Pick<SjMatch, "rating" | "matchType" | "extraMiles" | "discountEligible" | "provisional" | "routesVerified">;
  fare: SjLegFare;
  override?: SjPricingOverride | null;
}): SjPricedOffer | SjNoOffer {
  const { settings: s, match, fare } = input;
  const override = input.override ?? null;
  const normal = Math.round(fare.normalFareGbp * 100) / 100;
  const charges = Math.max(0, Math.min(normal, Math.round(fare.airportChargesGbp * 100) / 100));
  if (!Number.isFinite(normal) || normal <= 0) return { offer: false, reason: "bad_fare", explanation: ["no normal fare to start from"] };

  const ineligible = sjMatchPriceable(match);
  if (ineligible) return { offer: false, reason: "not_eligible", explanation: [ineligible] };
  if (override?.noOffer) return { offer: false, reason: "override_no_offer", explanation: ["you set this empty drive to no Smart Journey offer"] };

  const discountSource: SjPricedOffer["discountSource"] =
    override?.discountPercent !== undefined ? "override" : match.matchType === "full_route" ? "full_route" : "partial_route";
  const wanted =
    discountSource === "override" ? override!.discountPercent! : discountSource === "full_route" ? s.fullRouteDiscountPercent : s.partialRouteDiscountPercent;
  const discountPercent = Math.max(0, Math.min(s.maxDiscountPercent, wanted));

  const extraCostGbp = Math.round(((match.extraMiles ?? 0) * s.runningCostPerMileGbp[fare.vehicle] + charges) * 100) / 100;
  // Airport charges are never discounted.
  const discounted = charges + (normal - charges) * (1 - discountPercent / 100);

  let floorGbp: number;
  let floorReason: SjPricedOffer["floorReason"];
  if (override?.minimumPriceGbp !== undefined) {
    floorGbp = override.minimumPriceGbp;
    floorReason = "override_minimum";
  } else {
    const vehicleMin = s.minimumFareGbp[fare.vehicle];
    const contributionFloor = extraCostGbp + s.minimumContributionGbp;
    floorGbp = Math.max(vehicleMin, contributionFloor);
    floorReason = contributionFloor > vehicleMin ? "contribution" : "vehicle_minimum";
  }
  // Never at a loss, whatever the settings or override.
  floorGbp = Math.max(floorGbp, extraCostGbp);

  const fromDiscount = Math.floor(discounted);
  const floorWhole = Math.ceil(floorGbp - 1e-9);
  const priceGbp = Math.min(Math.max(fromDiscount, floorWhole), Math.floor(normal));
  const floorApplied = floorWhole > fromDiscount;
  const savingGbp = Math.round((normal - priceGbp) * 100) / 100;

  const explanation = [
    `normal fare ${gbp(normal)}${charges ? ` (includes ${gbp(charges)} airport charges, never discounted)` : ""}`,
    `${discountPercent}% off (${discountSource === "override" ? "your override for this drive" : discountSource === "full_route" ? "full-route fit" : "partial-route fit"}) gives ${gbp(Math.round(discounted * 100) / 100)}`,
    `floor ${gbp(Math.round(floorGbp * 100) / 100)}: ${
      floorReason === "override_minimum"
        ? "your minimum price for this drive"
        : floorReason === "contribution"
          ? `extra cost ${gbp(extraCostGbp)} (${match.extraMiles} extra miles${charges ? " + airport charges" : ""}) + ${gbp(s.minimumContributionGbp)} minimum contribution`
          : `${SJ_VEHICLE_LABELS[fare.vehicle]} minimum fare`
    }`,
  ];

  if (savingGbp < Math.max(0.01, s.minimumSavingGbp)) {
    explanation.push(savingGbp <= 0 ? "no saving after the floor: the customer sees the normal fare" : `saving ${gbp(savingGbp)} is under your ${gbp(s.minimumSavingGbp)} minimum: normal fare shown`);
    return { offer: false, reason: "no_saving", explanation };
  }
  explanation.push(`offer ${gbp(priceGbp)}, saving ${gbp(savingGbp)}${floorApplied ? " (set by the floor)" : ""}`);
  return {
    offer: true,
    priceGbp,
    normalFareGbp: normal,
    savingGbp,
    savingPercent: Math.round((savingGbp / normal) * 100),
    discountPercent,
    discountSource,
    floorGbp: Math.round(floorGbp * 100) / 100,
    floorReason,
    floorApplied,
    extraCostGbp,
    contributionGbp: Math.round((priceGbp - extraCostGbp) * 100) / 100,
    explanation,
  };
}

/** The offer a customer would get from several fitting drives: the lowest price, then the smallest time change. */
export function bestSmartJourneyOffer<T extends { offer: SjPricedOffer | SjNoOffer; shiftMinutes: number | null }>(candidates: T[]): (T & { offer: SjPricedOffer }) | null {
  const priced = candidates.filter((c): c is T & { offer: SjPricedOffer } => c.offer.offer);
  priced.sort((a, b) => a.offer.priceGbp - b.offer.priceGbp || Math.abs(a.shiftMinutes ?? 0) - Math.abs(b.shiftMinutes ?? 0));
  return priced[0] ?? null;
}
