/**
 * Which configured period set a journey's surcharge, and suggested wording for it (owner only).
 *
 * Prices nothing. The rate always comes from the engine's own tripSurchargeRate; this names the rule
 * behind it with the same matching helpers. The normal rate (evening, night, weekend) is never
 * explained: only a Christmas, special date or event rate that is higher than it.
 */
import { isPublishedPickupPlace, matchingEventVenuePickup, type EventVenuePickup } from "../../shared/event-venue-pickups";
import { isChristmasTrip, ownerPricingEngineOptions } from "../../shared/owner-pricing-config";
import { defaultSpecialDateFares, matchingSpecialDateFare } from "../../shared/special-date-fares";
import { tripSurchargeRate, type OwnerPricingEngineInput } from "./point-to-point-premium";

export type PremiumKind =
  | "christmas_eve" | "christmas_day" | "boxing_day" | "christmas_period"
  | "new_years_eve" | "new_years_day" | "event" | "special_date";

export type LegPremium = {
  /** Rate the engine applies to this leg. */
  rate: number;
  /** Rate the same leg has with no Christmas, special date or event rule. */
  normalRate: number;
  /** Set only when exactly one premium rule explains the higher rate. */
  premium: { kind: PremiumKind; ruleName: string } | null;
  /** The event whose collection rate won, when one did. */
  eventName?: string;
};

export type PremiumLeg = { date: string; time: string; pickup: string; dropoff: string };

/** `fixedPostcode`: the leg has a fixed postcode fare, which the engine only raises for special date rules. */
export function explainLegPremium(leg: PremiumLeg, pricing: OwnerPricingEngineInput, fixedPostcode = false): LegPremium {
  const endpoints = { pickup: leg.pickup, dropoff: leg.dropoff };
  const rate = tripSurchargeRate(leg.date, leg.time, pricing, endpoints, fixedPostcode);
  const plain = {
    ...pricing,
    christmas: { ...(pricing.christmas ?? {}), enabled: false },
    specialDateFares: [],
    eventVenuePickups: [],
  } as OwnerPricingEngineInput;
  const normalRate = tripSurchargeRate(leg.date, leg.time, plain, endpoints, fixedPostcode);
  if (!(rate > normalRate)) return { rate, normalRate, premium: null };

  const day = leg.date.slice(5);
  const found: Array<{ premium: NonNullable<LegPremium["premium"]>; eventName?: string }> = [];
  const options = ownerPricingEngineOptions(pricing);
  if (!fixedPostcode && options.christmasRate === rate && isChristmasTrip(options, [leg.date])) {
    const kind: PremiumKind = day === "12-24" ? "christmas_eve" : day === "12-25" ? "christmas_day" : day === "12-26" ? "boxing_day" : "christmas_period";
    found.push({ premium: { kind, ruleName: "Christmas" } });
  }
  const rules = pricing.specialDateFares ?? defaultSpecialDateFares();
  const events = pricing.eventVenuePickups ?? [];
  // Each rule on its own, so two rules at the same rate are both seen.
  for (const rule of rules) {
    const special = matchingSpecialDateFare([rule], leg.date, leg.time, endpoints, events);
    if (!special || special.rate !== rate) continue;
    const newYear = special.direction === "all" && /new year/i.test(special.name) && (day === "12-31" || day === "01-01");
    const kind: PremiumKind = special.direction !== "all" ? "event" : newYear ? (day === "12-31" ? "new_years_eve" : "new_years_day") : "special_date";
    found.push({ premium: { kind, ruleName: special.name } });
  }
  const venue = matchingEventVenuePickup(events, rules, `${leg.date}T${leg.time}`, leg.pickup);
  if (venue && venue.rate === rate) {
    found.push({ premium: { kind: "event", ruleName: venue.name }, eventName: venue.name.replace(/ venue pickup$/, "") });
  }
  // No rule, or several at the same rate: say nothing rather than pick a reason.
  return found.length === 1 ? { rate, normalRate, ...found[0]! } : { rate, normalRate, premium: null };
}

/** Owner's suggested wording (16 Dec 2026). Never shows a percentage. "special_date" has none: he writes it. */
export const PREMIUM_WORDING: Partial<Record<PremiumKind, string>> = {
  christmas_eve:
    "Please note that your requested journey falls within the Christmas holiday period, when enhanced fares apply due to increased demand and limited driver availability. Your quotation reflects these seasonal arrangements and includes a pre-booked private transfer.",
  boxing_day:
    "As your journey falls on Boxing Day, festive pricing applies. This reflects the exceptional demand for transport and reduced driver availability during the Christmas holidays. Your quoted fare is fixed in advance, giving you certainty over your travel costs.",
  new_years_eve:
    "As your journey falls on New Year’s Eve, one of the busiest nights of the year for private transport, enhanced fares apply. Your quotation reflects the increased demand and limited availability associated with this occasion.",
  new_years_day:
    "As your journey falls on New Year’s Day, festive pricing applies to reflect the seasonal demand for private transport and reduced driver availability during this period.",
  event:
    "Your quotation reflects the additional time and operational requirements associated with major events, including increased traffic, congestion and collection arrangements around the venue.",
};
PREMIUM_WORDING.christmas_day = PREMIUM_WORDING.christmas_eve;
PREMIUM_WORDING.christmas_period = PREMIUM_WORDING.christmas_eve;

export const RETURN_ONLY_FESTIVE_WORDING =
  "Please note that your return collection falls within a festive pricing period. The applicable seasonal rate has been included in your overall quotation.";

const FESTIVE: readonly PremiumKind[] = ["christmas_eve", "christmas_day", "boxing_day", "christmas_period", "new_years_eve", "new_years_day"];

/** Suggested wording for a quotation, or null when no premium applied. */
export function suggestPremiumWording(legs: Array<{ leg: "outbound" | "return" | "single"; premium: LegPremium["premium"] }>): string | null {
  const premium = legs.filter((l) => l.premium);
  if (!premium.length) return null;
  if (premium.length === 1 && premium[0]!.leg === "return" && FESTIVE.includes(premium[0]!.premium!.kind)) return RETURN_ONLY_FESTIVE_WORDING;
  return [...new Set(premium.map((l) => PREMIUM_WORDING[l.premium!.kind]).filter((w): w is string => Boolean(w)))].join("\n\n") || null;
}

/** How long after a listed event's last minute a collection there is still likely to be from it. */
const AFTER_EVENT_HOURS = 6;

/** A collection from a listed venue just after its event window closed (in practice, after midnight). */
export function lateEventCollection(leg: PremiumLeg, events: readonly EventVenuePickup[]): EventVenuePickup | null {
  const at = Date.parse(`${leg.date}T${leg.time}:00Z`);
  if (!Number.isFinite(at)) return null;
  return events.find((event) => {
    const end = Date.parse(`${event.end}:00Z`);
    return at > end && at <= end + AFTER_EVENT_HOURS * 3_600_000 && isPublishedPickupPlace([event], leg.pickup);
  }) ?? null;
}
