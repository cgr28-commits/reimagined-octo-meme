/**
 * GET /pricing/starting-fares: the "From" prices on the home page photograph (owner, 30 Dec 2026).
 *
 * Read-only, and it never leaves the Worker. A visitor's request reads the owner's pricing settings and does
 * arithmetic: no map look-up, no road router, nothing stored. So no amount of traffic, failure or concurrency can
 * run up a bill, and there is no stored price to go stale.
 *
 * Each price is one real journey between Belfast City Hall and the airport: Saloon, one way, whole vehicle, priced
 * by the website's own engine (calculateAuthoritativeWebsiteQuote) with the drive-to-pickup charge, airport charges
 * and tolls added as the quote page adds them. The only thing fixed here is the road distance, measured once with
 * the router the live quotes use. scripts/check-starting-fares.ts proves the result equals the public quote route's.
 *
 *  - Standard fare: an ordinary date and time at the lowest rate the settings charge for a real part of the week,
 *    never a special-date rule, bank holiday or Christmas period. If every hour carries a surcharge, so does the price.
 *  - No discounts: no Smart Journey price, promotion or return discount is ever applied.
 *  - Any doubt gives no price. The built-in default settings (what a failed read falls back to) are never used.
 */
import { corsHeaders } from "../shared/google-places";
import { quoteAirportAccessCharges } from "../shared/meet-greet";
import { isBankHolidayPeriod } from "../shared/seasonal-booking-message";
import { matchingSpecialDateFare } from "../shared/special-date-fares";
import { believableFare, emptyStartingFares, STARTING_FARE_AIRPORTS, type StartingFareAirport, type StartingFares } from "../shared/starting-fares";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { tripSurchargeRate } from "../../../src/lib/point-to-point-premium";
import { calculateAuthoritativeWebsiteQuote } from "../../../src/lib/quote-service";
import { SALOON_VEHICLE } from "../../../src/lib/vehicle-selection";
import { getOwnerPricingSettings } from "./owner-pricing-store";
import { resolvePositioningChargeGbp } from "./positioning-charge";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Hours in an ordinary week a rate must cover before its price is advertised, so it is never a token slot. */
const LEAST_HOURS_A_WEEK = 12;

/** The public place each price is measured from. "Belfast" on the page means the city centre. */
export const BELFAST_REFERENCE = { address: "Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK", postcode: "BT1 5GS", lat: 54.5964, lng: -5.9301 } as const;

/**
 * Road distances for these six journeys, and from the operating base to City Hall, read from the public road router
 * the live quotes use (router.project-osrm.org) on 30 Dec 2026. Read them again if a road changes.
 */
export const REFERENCE_ROUTES: Record<StartingFareAirport, { to: Leg; from: Leg }> = {
  BFS: { to: { distanceKm: 25.8232, durationMinutes: 25.1 }, from: { distanceKm: 25.9727, durationMinutes: 25.7 } },
  DUB: { to: { distanceKm: 158.721, durationMinutes: 110.5 }, from: { distanceKm: 158.9864, durationMinutes: 110.7 } },
  BHD: { to: { distanceKm: 7.3857, durationMinutes: 12.4 }, from: { distanceKm: 5.3137, durationMinutes: 11.2 } },
};
export const BASE_TO_REFERENCE: Leg = { distanceKm: 14.6717, durationMinutes: 15.2 };

type Leg = { distanceKm: number; durationMinutes: number };
type Pricing = Awaited<ReturnType<typeof getOwnerPricingSettings>>;
type Env = { TRACKING_STORE?: KVNamespace };

export const isStartingFaresPath = (path: string) => path === "/pricing/starting-fares" || path === "/api/pricing/starting-fares";

/** An ordinary date and time, from a week ahead, at the lowest rate that covers a real part of the week. */
export function standardFareMoment(pricing: Pricing, now: Date): { date: string; time: string; rate: number } | null {
  const anyJourney = (pricing.specialDateFares ?? []).filter((rule) => rule.enabled).map((rule) => ({ ...rule, direction: "all" as const }));
  const times = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, "0")}:30`);
  const rates = new Map<number, { hours: number; date: string; time: string }>();
  const weekdays = new Set<number>();
  for (let ahead = 7; ahead < 120 && weekdays.size < 7; ahead += 1) {
    const day = new Date(now.getTime() + ahead * DAY_MS);
    const date = day.toISOString().slice(0, 10);
    const monthDay = date.slice(5);
    if (weekdays.has(day.getUTCDay()) || isBankHolidayPeriod(date) || monthDay >= "12-14" || monthDay <= "01-02") continue;
    // Any special rule that day, for any place, and the day is not an ordinary one.
    if (times.some((time) => matchingSpecialDateFare(anyJourney, date, time, {}, []))) continue;
    weekdays.add(day.getUTCDay());
    for (const time of times) {
      const rate = tripSurchargeRate(date, time, pricing);
      const seen = rates.get(rate);
      if (seen) seen.hours += 1;
      else rates.set(rate, { hours: 1, date, time });
    }
  }
  // Without one ordinary day of each kind, what a normal week costs is not known.
  if (weekdays.size < 7) return null;
  const [rate, found] = [...rates].filter(([, r]) => r.hours >= LEAST_HOURS_A_WEEK).sort(([a], [b]) => a - b)[0] ?? [];
  return rate === undefined || !found ? null : { date: found.date, time: found.time, rate };
}

async function startingFare(pricing: Pricing, airport: StartingFareAirport, fromAirport: boolean, moment: { date: string; time: string }): Promise<number | null> {
  const at = SERVED_AIRPORTS.find((a) => a.code === airport)!;
  const hall = BELFAST_REFERENCE;
  const drive = await resolvePositioningChargeGbp({
    settings: pricing.profitability,
    airportTransfer: true,
    fromAirport,
    pickup: fromAirport ? at : hall,
    dropoff: fromAirport ? hall : at,
    measureLeg: async () => BASE_TO_REFERENCE,
  });
  const quote = calculateAuthoritativeWebsiteQuote({
    airportCode: airport,
    fromAirport,
    pickupAddress: fromAirport ? at.formattedAddress : hall.address,
    dropoffAddress: fromAirport ? hall.address : at.formattedAddress,
    destinationLat: fromAirport ? hall.lat : at.lat,
    destinationLng: fromAirport ? hall.lng : at.lng,
    destinationPostalCode: fromAirport ? hall.postcode : at.postalCode,
    returnJourney: false,
    outboundDate: moment.date,
    outboundTime: moment.time,
    passengers: 1,
    suitcases: 1,
    vehicleType: SALOON_VEHICLE,
    routeMetrics: { ...REFERENCE_ROUTES[airport][fromAirport ? "from" : "to"] },
    positioningChargeGbp: drive.chargeGbp,
    corridorEndpoints: fromAirport ? { pickup: at, dropoff: hall } : { pickup: hall, dropoff: at },
    pricing,
  });
  if (!quote.ok || quote.vehicleType !== SALOON_VEHICLE) return null;
  const access = quoteAirportAccessCharges({
    airportCode: airport, fromAirport, returnJourney: false, outboundChoice: "free", fees: pricing.meetGreet, terminalAccessFees: pricing.terminalAccess,
  });
  const total = composeWebsiteFareBreakdown({
    journeyFareBeforeAirportAccessGbp: quote.journeyFareGbp ?? quote.amount,
    airportFixedCostsGbp: quote.airportFixedCostsGbp ?? 0,
    nightWeekendSurchargeGbp: quote.nightWeekendSurchargeGbp ?? 0,
    airportAccessChargeGbp: access.airportAccessChargeGbp,
    outboundAirportAccessChargeGbp: access.outboundAirportAccessChargeGbp,
    returnJourney: false,
    preserveFixedFarePence: quote.preserveBfsMinimumPence === true,
  }).finalAmountPayableGbp;
  // Never advertise less than the customer would pay.
  return believableFare(Math.ceil(total));
}

export async function workOutStartingFares(pricing: Pricing, now: Date): Promise<StartingFares> {
  const fares = emptyStartingFares();
  const moment = standardFareMoment(pricing, now);
  if (!moment) return fares;
  for (const airport of STARTING_FARE_AIRPORTS) for (const fromAirport of [false, true]) {
    fares[airport][fromAirport ? "fromAirportGbp" : "toAirportGbp"] = await startingFare(pricing, airport, fromAirport, moment).catch(() => null);
  }
  return fares;
}

/** The last answer, kept in memory to save the arithmetic. Only good for the same settings on the same day. */
let last: { key: string; fares: StartingFares } | null = null;

export async function currentStartingFares(env: Env, now: Date = new Date()): Promise<StartingFares | null> {
  if (!env.TRACKING_STORE) return null;
  const pricing = await getOwnerPricingSettings(env.TRACKING_STORE);
  // Version 1 is the built-in defaults: what a failed read returns. Never advertise those.
  if (!(pricing.version > 1)) return null;
  const key = `${pricing.version}|${pricing.updatedAt}|${now.toISOString().slice(0, 10)}`;
  if (last?.key !== key) last = { key, fares: await workOutStartingFares(pricing, now) };
  return last.fares;
}

export async function handleStartingFares(request: Request, env: Env, origin: string | null): Promise<Response> {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(origin) };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (request.method !== "GET") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers });
  const fares = await currentStartingFares(env).catch(() => null);
  return new Response(JSON.stringify(fares ? { ok: true, fares } : { ok: false }), { status: fares ? 200 : 503, headers });
}
