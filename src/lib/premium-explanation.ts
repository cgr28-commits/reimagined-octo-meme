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
  | "new_years_eve" | "new_years_night" | "new_years_day" | "st_patricks_day" | "event" | "special_date";

/**
 * The annual holidays (owner decision, 18 Dec 2026) are "special date" rules in the settings, whatever they are called.
 * A rule that covers the whole journey ("all") and sets the rate on one of these days is named by the day itself,
 * never by the rule's name, so a wrongly named rule can't change the wording.
 */
function holidayKind(date: string, time: string): PremiumKind | null {
  switch (date.slice(5)) {
    case "12-24": return "christmas_eve";
    case "12-25": return "christmas_day";
    case "12-26": return "boxing_day";
    case "12-31": return "new_years_eve";
    // The small hours of 1 January are the end of New Year's Eve night, whatever the journey (a collection or an
    // early airport run), so the wording speaks of the journey, never of a "collection".
    case "01-01": return time < "06:00" ? "new_years_night" : "new_years_day";
    case "03-17": return "st_patricks_day";
    default: return null;
  }
}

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
    const kind: PremiumKind = special.direction !== "all" ? "event" : holidayKind(leg.date, leg.time) ?? "special_date";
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
  // Both approved by the owner, 18 Dec 2026 (St Patrick's Day in his own revised words).
  new_years_night:
    "As your journey falls in the early hours of New Year’s Day, at the end of one of the busiest nights of the year for private transport, enhanced fares apply. Your quotation reflects the increased demand and limited availability associated with this occasion.",
  st_patricks_day:
    "As your journey falls on St Patrick’s Day, a special rate applies to reflect increased demand and limited driver availability. This is already included in your fixed quotation.",
  event:
    "Your quotation reflects the additional time and operational requirements associated with major events, including increased traffic, congestion and collection arrangements around the venue.",
};
PREMIUM_WORDING.christmas_day = PREMIUM_WORDING.christmas_eve;
PREMIUM_WORDING.christmas_period = PREMIUM_WORDING.christmas_eve;

export const RETURN_ONLY_FESTIVE_WORDING =
  "Please note that your return collection falls within a festive pricing period. The applicable seasonal rate has been included in your overall quotation.";

const FESTIVE: readonly PremiumKind[] = ["christmas_eve", "christmas_day", "boxing_day", "christmas_period", "new_years_eve", "new_years_night", "new_years_day"];

/** Suggested wording for a quotation, or null when no premium applied. */
export function suggestPremiumWording(legs: Array<{ leg: "outbound" | "return" | "single"; premium: LegPremium["premium"] }>): string | null {
  const premium = legs.filter((l) => l.premium);
  if (!premium.length) return null;
  if (premium.length === 1 && premium[0]!.leg === "return" && FESTIVE.includes(premium[0]!.premium!.kind)) return RETURN_ONLY_FESTIVE_WORDING;
  return [...new Set(premium.map((l) => PREMIUM_WORDING[l.premium!.kind]).filter((w): w is string => Boolean(w)))].join("\n\n") || null;
}

export type ExplainedLeg = {
  /** "single" for a one-way journey. */
  leg: "outbound" | "return" | "single";
  date: string;
  time: string;
  premium: LegPremium["premium"];
};

const longDate = (date: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long" }).format(new Date(`${date}T12:00:00Z`));

/**
 * Suggested wording for a quotation, saying which journeys it applies to, or null when no premium was charged.
 * `journeys`: each journey's legs, in order. Only legs whose premium was proven by the calculator should carry one.
 * Never a percentage, a rule's name or a figure: only the occasion and the journeys it applies to.
 */
export function suggestQuotationExplanation(journeys: ExplainedLeg[][]): string | null {
  const legs = journeys.flat();
  const charged = legs.filter((l) => l.premium);
  if (!charged.length) return null;
  // The owner's own wording for a return whose collection alone falls in a festive period.
  if (journeys.length === 1 && charged.length === 1 && charged[0]!.leg === "return" && FESTIVE.includes(charged[0]!.premium!.kind)) return RETURN_ONLY_FESTIVE_WORDING;
  const groups = new Map<string, ExplainedLeg[]>();
  for (const l of charged) {
    const text = PREMIUM_WORDING[l.premium!.kind];
    if (!text) return null; // a rate the owner has no wording for: he writes it himself
    groups.set(text, [...(groups.get(text) ?? []), l]);
  }
  const several = legs.length > 1;
  const name = (l: ExplainedLeg) => `${l.leg === "outbound" ? "outward journey" : l.leg === "return" ? "return journey" : "journey"} on ${longDate(l.date)}`;
  return [...groups]
    .map(([text, applies]) => {
      if (!several) return text;
      if (applies.length === legs.length) {
        const pair = legs.length === 2 && legs.some((l) => l.leg === "outbound") && legs.some((l) => l.leg === "return");
        return `${text} This applies to ${pair ? "both your outward and return journeys" : legs.length === 2 ? "both of your journeys" : "all of your journeys"}.`;
      }
      const list = applies.map(name);
      return `${text} This applies to your ${list.length > 1 ? `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}` : list[0]}.`;
    })
    .join("\n\n");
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
