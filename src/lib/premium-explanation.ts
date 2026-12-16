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
  /** Rate the engine applied to this leg. */
  rate: number;
  /** Rate the same leg has with no Christmas, special date or event rule. */
  normalRate: number;
  /** Set only when a premium period raised the rate above normal. */
  premium: { kind: PremiumKind; ruleName: string } | null;
  /** The event whose collection rate won, when one did. */
  eventName?: string;
};

export type PremiumLeg = { date: string; time: string; pickup: string; dropoff: string };

export function explainLegPremium(leg: PremiumLeg, pricing: OwnerPricingEngineInput): LegPremium {
  const endpoints = { pickup: leg.pickup, dropoff: leg.dropoff };
  const rate = tripSurchargeRate(leg.date, leg.time, pricing, endpoints);
  const plain = {
    ...pricing,
    christmas: { ...(pricing.christmas ?? {}), enabled: false },
    specialDateFares: [],
    eventVenuePickups: [],
  } as OwnerPricingEngineInput;
  const normalRate = tripSurchargeRate(leg.date, leg.time, plain, endpoints);
  if (!(rate > normalRate)) return { rate, normalRate, premium: null };

  const options = ownerPricingEngineOptions(pricing);
  if (options.christmasRate === rate && isChristmasTrip(options, [leg.date])) {
    const day = leg.date.slice(5);
    const kind: PremiumKind = day === "12-24" ? "christmas_eve" : day === "12-25" ? "christmas_day" : day === "12-26" ? "boxing_day" : "christmas_period";
    return { rate, normalRate, premium: { kind, ruleName: "Christmas" } };
  }
  const rules = pricing.specialDateFares ?? defaultSpecialDateFares();
  const events = pricing.eventVenuePickups ?? [];
  const special = matchingSpecialDateFare(rules, leg.date, leg.time, endpoints, events);
  if (special && special.rate === rate) {
    const day = leg.date.slice(5);
    if (special.direction !== "all") return { rate, normalRate, premium: { kind: "event", ruleName: special.name } };
    if (/new year/i.test(special.name) && (day === "12-31" || day === "01-01")) {
      return { rate, normalRate, premium: { kind: day === "12-31" ? "new_years_eve" : "new_years_day", ruleName: special.name } };
    }
    return { rate, normalRate, premium: { kind: "special_date", ruleName: special.name } };
  }
  const venue = matchingEventVenuePickup(events, rules, `${leg.date}T${leg.time}`, leg.pickup);
  if (venue && venue.rate === rate) {
    return { rate, normalRate, premium: { kind: "event", ruleName: venue.name }, eventName: venue.name.replace(/ venue pickup$/, "") };
  }
  // The rate is higher but no rule explains it: say nothing rather than invent a reason.
  return { rate, normalRate, premium: null };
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
