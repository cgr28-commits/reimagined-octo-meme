/**
 * Smart Journey (Stage 2b): what a passenger riding one of the owner's empty drives would pay.
 *
 * Pure rules, no storage and no network. Stage 2b is owner-only: nothing calls this from a
 * customer quote, checkout or message until Stage 2c is approved.
 *
 * How a price is worked out, for one leg:
 *   1. Start from the normal website fare for that leg (the same price the quote tool gives).
 *   2. Take the discount for the kind of fit (full route or partial route), or the owner's own
 *      discount or fixed fare for that empty drive. Airport charges are never discounted.
 *   3. Safeguards, which the owner's own drive prices stay inside too:
 *        - never more than the maximum discount;
 *        - never below the vehicle's minimum fare (or the drive's own, higher, minimum);
 *        - never leaving less than the minimum contribution after the extra costs.
 *      Extra costs are the genuine additional costs of carrying this passenger: running cost of
 *      the extra miles, airport charges, tolls and other costs the owner sets for the drive, and
 *      the card processing fee on the passenger's payment.
 *   4. Whole pounds. Never more than the normal fare, never below the extra cost (never at a loss).
 *   5. No offer when the saving would be smaller than the minimum saving, or the match is not a
 *      Good, confirmed, road-checked fit on a drive that can carry a discount. Possible fits are
 *      shown to the owner for planning only; provisional ones never get a discount.
 *
 * There is no hourly earnings target: only the costs and minimums the owner sets.
 * A Smart Journey price replaces the normal leg price. It never stacks with promo codes or the 5%
 * return discount (Stage 2c offers it separately, as an optional alternative to the normal quote).
 */

import { isExecutiveVehicle } from "./executive-vehicle";
import { isPublicMinibusVehicle } from "./owner-pricing-config";
import type { SjMatch } from "./smart-journey-match";
import type { SjOnwardMatch } from "./smart-journey-onward";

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
  /** No discount, including the owner's own drive prices, ever goes above this. */
  maxDiscountPercent: number;
  /** Lowest Smart Journey fare per vehicle (£). */
  minimumFareGbp: Record<SjVehicleClass, number>;
  /** Fuel and wear for each extra mile the detour adds (£ per mile). */
  runningCostPerMileGbp: Record<SjVehicleClass, number>;
  /** Card processing fee on the passenger's payment: a percentage plus a fixed amount per payment. */
  cardFeePercent: number;
  cardFeeFixedGbp: number;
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
  // Stripe's standard UK card rate; the owner can change it.
  cardFeePercent: 1.5,
  cardFeeFixedGbp: 0.2,
  minimumContributionGbp: 15,
  minimumSavingGbp: 5,
};

/** One empty drive's own pricing, set by the owner. Always inside the safeguards above. */
export type SjPricingOverride = {
  /** Never offer a Smart Journey price on this drive. */
  noOffer?: boolean;
  /** Use this discount on this drive instead of the full/partial route discount (still capped). */
  discountPercent?: number;
  /** A fixed fare for journeys on this drive (raised to the safeguards if it would breach them). */
  fixedFareGbp?: number;
  /** This drive's own minimum fare, used when higher than the vehicle minimum. */
  minimumPriceGbp?: number;
  /** Tolls and other genuine costs this drive adds when carrying a passenger (£). */
  extraCostsGbp?: number;
  /** The drive as the owner saw it when setting this (e.g. "Belfast → Newry · Sun 20 Dec 11:00"). */
  label?: string;
  note?: string;
  setAt: string;
};

/**
 * The stable key of an empty drive: the commitment before it and the one after it
 * ("start"/"end" at either end of the diary). The same key Stage 1c uses for the owner's choices,
 * so it survives the diary being rebuilt.
 */
export function driveKeyOf(m: { prevId: string | null; nextId: string | null; ownId?: string | null }): string {
  // An owner-entered drive is its own commitment: key it by that, so it is unique on every day.
  if (m.ownId) return `drive>${m.ownId}`;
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
    cardFeePercent: Math.round(num(s.cardFeePercent, d.cardFeePercent, 0, 10, 0.01) * 100) / 100,
    cardFeeFixedGbp: money(s.cardFeeFixedGbp, d.cardFeeFixedGbp, 5),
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
  const given = (v: unknown) => v !== undefined && v !== null && v !== "";
  if (r.noOffer === true) o.noOffer = true;
  if (given(r.discountPercent)) {
    const n = Number(r.discountPercent);
    if (!Number.isFinite(n) || n < 0 || n > 50) errors.push("Discount must be between 0% and 50%.");
    else o.discountPercent = Math.round(n);
  }
  for (const [field, label] of [
    ["fixedFareGbp", "Fixed fare"],
    ["minimumPriceGbp", "Minimum fare"],
    ["extraCostsGbp", "Tolls and other costs"],
  ] as const) {
    if (!given(r[field])) continue;
    const n = Number(r[field]);
    if (!Number.isFinite(n) || n < 0 || n > 2000) errors.push(`${label} must be between £0 and £2,000.`);
    else o[field] = Math.round(n * 100) / 100;
  }
  if (o.discountPercent !== undefined && o.fixedFareGbp !== undefined) errors.push("Choose a discount or a fixed fare, not both.");
  const note = typeof r.note === "string" ? r.note.trim().slice(0, 200) : "";
  if (note) o.note = note;
  const label = typeof r.label === "string" ? r.label.trim().slice(0, 160) : "";
  if (label) o.label = label;
  if (!o.noOffer && o.discountPercent === undefined && o.fixedFareGbp === undefined && o.minimumPriceGbp === undefined && o.extraCostsGbp === undefined) {
    errors.push("Choose no offer, a discount, a fixed fare, a minimum fare or extra costs (or clear it).");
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
  discountSource: "full_route" | "partial_route" | "override" | "fixed_fare";
  floorGbp: number;
  floorReason: "vehicle_minimum" | "contribution" | "override_minimum" | "max_discount";
  /** Decided by a safeguard rather than the discount or fixed fare. */
  floorApplied: boolean;
  /** Running cost of the extra miles + airport charges + tolls/other costs + card fee. */
  extraCostGbp: number;
  costs: { runningGbp: number; airportGbp: number; tollsAndOtherGbp: number; cardFeeGbp: number };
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
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Whether a match may ever carry a customer price. Only Good, confirmed, road-checked fits. */
export function sjMatchPriceable(match: Pick<SjMatch, "rating" | "discountEligible" | "provisional" | "routesVerified" | "extraMiles">): string | null {
  if (match.provisional) return "rests on an unconfirmed booking: never discounted";
  if (match.rating !== "good") return "possible fit: shown to you for planning, never offered automatically";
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
  const normal = r2(fare.normalFareGbp);
  if (!Number.isFinite(normal) || normal <= 0) return { offer: false, reason: "bad_fare", explanation: ["no normal fare to start from"] };
  const charges = Math.max(0, Math.min(normal, r2(fare.airportChargesGbp || 0)));

  const ineligible = sjMatchPriceable(match);
  if (ineligible) return { offer: false, reason: "not_eligible", explanation: [ineligible] };
  if (override?.noOffer) return { offer: false, reason: "override_no_offer", explanation: ["you set this empty drive to no Smart Journey offer"] };

  // Costs that do not depend on the price, then the card fee, which does.
  const runningGbp = r2((match.extraMiles ?? 0) * s.runningCostPerMileGbp[fare.vehicle]);
  const tollsAndOtherGbp = r2(override?.extraCostsGbp ?? 0);
  const fixedCosts = runningGbp + charges + tollsAndOtherGbp;
  const pct = s.cardFeePercent / 100;
  const feeOn = (price: number) => r2(price * pct + s.cardFeeFixedGbp);
  /** Lowest price that still covers the costs, the card fee on itself, and `margin`. */
  const coverWith = (margin: number) => (fixedCosts + s.cardFeeFixedGbp + margin) / (1 - pct);

  // What the discount or fixed fare asks for.
  let discountSource: SjPricedOffer["discountSource"];
  let asked: number;
  if (override?.fixedFareGbp !== undefined) {
    discountSource = "fixed_fare";
    asked = override.fixedFareGbp;
  } else {
    discountSource = override?.discountPercent !== undefined ? "override" : match.matchType === "full_route" ? "full_route" : "partial_route";
    const wanted = discountSource === "override" ? override!.discountPercent! : discountSource === "full_route" ? s.fullRouteDiscountPercent : s.partialRouteDiscountPercent;
    const pctOff = Math.max(0, Math.min(s.maxDiscountPercent, wanted));
    // Airport charges are never discounted.
    asked = charges + (normal - charges) * (1 - pctOff / 100);
  }

  // Safeguards: the highest of these is the floor.
  const floors: { gbp: number; reason: SjPricedOffer["floorReason"] }[] = [
    { gbp: s.minimumFareGbp[fare.vehicle], reason: "vehicle_minimum" },
    { gbp: coverWith(s.minimumContributionGbp), reason: "contribution" },
    // The maximum discount also limits a fixed fare (airport charges stay full).
    { gbp: charges + (normal - charges) * (1 - s.maxDiscountPercent / 100), reason: "max_discount" },
  ];
  if (override?.minimumPriceGbp !== undefined) floors.push({ gbp: override.minimumPriceGbp, reason: "override_minimum" });
  const top = floors.reduce((a, b) => (b.gbp > a.gbp ? b : a));
  // Never at a loss, whatever the settings.
  const floorGbp = Math.max(top.gbp, coverWith(0));

  const fromAsk = Math.floor(asked + 1e-9);
  const floorWhole = Math.ceil(floorGbp - 1e-9);
  const priceGbp = Math.min(Math.max(fromAsk, floorWhole), Math.floor(normal));
  const floorApplied = floorWhole > fromAsk;
  const savingGbp = r2(normal - priceGbp);
  const cardFeeGbp = feeOn(priceGbp);
  const extraCostGbp = r2(fixedCosts + cardFeeGbp);

  const costParts = [
    match.extraMiles ? `${gbp(runningGbp)} running (${match.extraMiles} extra miles)` : "",
    charges ? `${gbp(charges)} airport charges` : "",
    tollsAndOtherGbp ? `${gbp(tollsAndOtherGbp)} tolls/other` : "",
    `${gbp(cardFeeGbp)} card fee`,
  ].filter(Boolean);
  const explanation = [
    `normal fare ${gbp(normal)}${charges ? ` (includes ${gbp(charges)} airport charges, never discounted)` : ""}`,
    discountSource === "fixed_fare"
      ? `your fixed fare for this drive: ${gbp(asked)}`
      : `${Math.round((1 - (asked - charges) / Math.max(0.01, normal - charges)) * 100)}% off (${discountSource === "override" ? "your discount for this drive" : discountSource === "full_route" ? "full-route fit" : "partial-route fit"}) gives ${gbp(r2(asked))}`,
    costParts.length === 1 ? `extra costs: ${costParts[0]}` : `extra costs ${gbp(extraCostGbp)}: ${costParts.join(" + ")}`,
    `floor ${gbp(r2(floorGbp))}: ${
      top.reason === "override_minimum"
        ? "your minimum fare for this drive"
        : top.reason === "contribution"
          ? `extra costs + ${gbp(s.minimumContributionGbp)} minimum contribution`
          : top.reason === "max_discount"
            ? `your ${s.maxDiscountPercent}% maximum discount`
            : `${SJ_VEHICLE_LABELS[fare.vehicle]} minimum fare`
    }`,
  ];

  if (savingGbp < Math.max(0.01, s.minimumSavingGbp)) {
    explanation.push(savingGbp <= 0 ? "no saving after the safeguards: the customer sees the normal fare" : `saving ${gbp(savingGbp)} is under your ${gbp(s.minimumSavingGbp)} minimum: normal fare shown`);
    return { offer: false, reason: "no_saving", explanation };
  }
  explanation.push(`offer ${gbp(priceGbp)}, saving ${gbp(savingGbp)}${floorApplied ? " (raised to the floor)" : ""}`);
  return {
    offer: true,
    priceGbp,
    normalFareGbp: normal,
    savingGbp,
    savingPercent: Math.round((savingGbp / normal) * 100),
    discountPercent: Math.round((1 - priceGbp / normal) * 100),
    discountSource,
    floorGbp: r2(floorGbp),
    floorReason: top.reason,
    floorApplied,
    extraCostGbp,
    costs: { runningGbp, airportGbp: charges, tollsAndOtherGbp, cardFeeGbp },
    contributionGbp: r2(priceGbp - extraCostGbp),
    explanation,
  };
}

/**
 * Onward fares (owner request, 22 Dec 2026): a journey starting near where a confirmed job ends. Its own switch (off to
 * begin with) and figures; the vehicle minimums, maximum discount, card fee and smallest saving above apply as well.
 */
export type SjOnwardSettings = {
  enabled: boolean;
  /** Discount for an onward journey after a job ending in Northern Ireland. */
  discountPercent: number;
  /** Discount for a journey back to Northern Ireland after a job ending in the Republic. */
  roiReturnDiscountPercent: number;
  /** What must be left after every cost of the trip, including the drive back with nobody aboard (£). */
  minimumContributionGbp: number;
  /** Tolls and other costs counted on every journey to or from the Republic (£). */
  crossBorderCostsGbp: number;
  /** Longest wait between the job ending and the onward pickup (minutes). */
  maxWaitMinutes: number;
};

export const DEFAULT_SJ_ONWARD_SETTINGS: SjOnwardSettings = {
  enabled: false,
  discountPercent: 10,
  roiReturnDiscountPercent: 10,
  minimumContributionGbp: 40,
  crossBorderCostsGbp: 10,
  maxWaitMinutes: 180,
};

/** Each figure clamped to a sensible range; no percentage above the owner's maximum discount, as with the other fares. */
export function normalizeSjOnwardSettings(raw: unknown, maxDiscountPercent = 50): SjOnwardSettings {
  const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_SJ_ONWARD_SETTINGS;
  return {
    enabled: s.enabled === true,
    discountPercent: Math.min(maxDiscountPercent, num(s.discountPercent, d.discountPercent, 0, 50)),
    roiReturnDiscountPercent: Math.min(maxDiscountPercent, num(s.roiReturnDiscountPercent, d.roiReturnDiscountPercent, 0, 50)),
    minimumContributionGbp: money(s.minimumContributionGbp, d.minimumContributionGbp, 500),
    crossBorderCostsGbp: money(s.crossBorderCostsGbp, d.crossBorderCostsGbp, 200),
    maxWaitMinutes: num(s.maxWaitMinutes, d.maxWaitMinutes, 0, 720),
  };
}

/**
 * The owner's own price for the empty drive leaving a job also governs an onward fare from that job (independent review,
 * 22 Dec 2026): "no offer" means none; his minimum or fixed fare is the least an onward fare may be; his smaller discount
 * is the most it may take off; his extra costs are counted.
 */
export function onwardOverrideFor(overrides: Record<string, SjPricingOverride>, match: SjOnwardMatch, onward: SjOnwardSettings): SjPricingOverride | null {
  const own = Object.entries(overrides).filter(([key]) => key === match.onward.driveKey || key.startsWith(`${match.onward.afterId}>`)).map(([, o]) => o);
  if (!own.length) return null;
  const pct = match.onward.roiReturn ? onward.roiReturnDiscountPercent : onward.discountPercent;
  const least = Math.max(0, ...own.flatMap((o) => [o.minimumPriceGbp ?? 0, o.fixedFareGbp ?? 0]));
  return {
    setAt: own[0]!.setAt,
    ...(own.some((o) => o.noOffer) ? { noOffer: true } : {}),
    ...(own.some((o) => o.discountPercent !== undefined) ? { discountPercent: Math.min(pct, ...own.map((o) => o.discountPercent ?? pct)) } : {}),
    ...(least > 0 ? { minimumPriceGbp: least } : {}),
    extraCostsGbp: Math.max(0, ...own.map((o) => o.extraCostsGbp ?? 0)),
  };
}

/**
 * The price of an onward journey: the same rules as any Smart Journey fare, with the onward discount, and every mile of
 * the trip counted as a cost (to the pickup, the ride, and the drive home or to the next job with nobody aboard). So it
 * pays for itself even if no return passenger is ever found.
 */
export function priceOnwardLeg(input: {
  settings: SjPricingSettings;
  onward: SjOnwardSettings;
  match: SjOnwardMatch;
  fare: SjLegFare;
  override?: SjPricingOverride | null;
}): SjPricedOffer | SjNoOffer {
  const { match, onward } = input;
  const tolls = match.onward.crossBorder ? onward.crossBorderCostsGbp : 0;
  const own = input.override ?? null;
  const priced = priceSmartJourneyLeg({
    settings: {
      ...input.settings,
      partialRouteDiscountPercent: match.onward.roiReturn ? onward.roiReturnDiscountPercent : onward.discountPercent,
      minimumContributionGbp: Math.max(input.settings.minimumContributionGbp, onward.minimumContributionGbp),
    },
    match: { ...match, matchType: "partial_route", extraMiles: match.onward.fullCostMiles },
    fare: input.fare,
    override: own || tolls ? { ...(own ?? { setAt: "onward" }), extraCostsGbp: (own?.extraCostsGbp ?? 0) + tolls } : null,
  });
  const explanation = priced.explanation.map((x) =>
    x.replace("partial-route fit", match.onward.roiReturn ? "return towards Northern Ireland" : "onward journey").replace("extra miles)", "miles, including the drive back with nobody aboard)"),
  );
  return { ...priced, explanation };
}

/** The offer a customer would get from several fitting drives: the lowest price, then the smallest time change. */
export function bestSmartJourneyOffer<T extends { offer: SjPricedOffer | SjNoOffer; shiftMinutes: number | null }>(candidates: T[]): (T & { offer: SjPricedOffer }) | null {
  const priced = candidates.filter((c): c is T & { offer: SjPricedOffer } => c.offer.offer);
  priced.sort((a, b) => a.offer.priceGbp - b.offer.priceGbp || Math.abs(a.shiftMinutes ?? 0) - Math.abs(b.shiftMinutes ?? 0));
  return priced[0] ?? null;
}
