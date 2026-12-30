/**
 * GET /pricing/starting-fares: the "From" prices on the home page photograph (owner, 30 Dec 2026).
 *
 * Read-only. Each price is what the website's own quotation handler gives for one real journey between Belfast
 * city centre (City Hall) and the airport: Saloon, one way, whole vehicle. So every pricing setting on the Owner
 * Dashboard is in it, the private drive-to-pickup charge included, without that setting being published.
 *
 *  - Standard fare: priced for an ordinary date and time at the lowest rate the settings charge, never a
 *    special-date rule, bank holiday or Christmas period. If every hour carries a surcharge, so does the price.
 *  - Airport charges and tolls are added as the quote page adds them.
 *  - No discounts: the handler is given no booking store, so no Smart Journey price, promotion or return
 *    discount can apply, and nothing about a customer or a quote can be recorded.
 *  - Worked out again when the pricing settings change, and once a day. Otherwise the stored answer is used, so
 *    visitors do not cause map look-ups.
 *  - Any doubt gives no price: the built-in default settings (what a failed read falls back to) are never used.
 */
import { corsHeaders } from "../shared/google-places";
import { quoteAirportAccessCharges } from "../shared/meet-greet";
import { isBankHolidayPeriod } from "../shared/seasonal-booking-message";
import { matchingSpecialDateFare } from "../shared/special-date-fares";
import { believableFare, emptyStartingFares, everyFareFound, parseStartingFares, STARTING_FARE_AIRPORTS, type StartingFareAirport, type StartingFares } from "../shared/starting-fares";
import { SERVED_AIRPORTS } from "../shared/served-airports";
import { composeWebsiteFareBreakdown } from "../shared/website-fare-breakdown";
import { tripSurchargeRate } from "../../../src/lib/point-to-point-premium";
import { SALOON_VEHICLE } from "../../../src/lib/vehicle-selection";
import { mainQuoteRequestBody, priceWithMainQuoteTool, type MainQuoteEnv } from "./main-quote-pricing";
import { getOwnerPricingSettings } from "./owner-pricing-store";
import { withQuoteInternals } from "./quote-handlers";

export const STARTING_FARES_KEY = "starting-fares:v1";
const DAY_MS = 24 * 60 * 60 * 1000;
/** After an incomplete answer, how long to wait before asking the maps again. */
const RETRY_AFTER_MS = 10 * 60 * 1000;

/** The public place each price is measured from. "Belfast" on the page means the city centre. */
export const BELFAST_REFERENCE = "Belfast City Hall, Donegall Square N, Belfast BT1 5GS, UK";

type Pricing = Awaited<ReturnType<typeof getOwnerPricingSettings>>;
type Env = { TRACKING_STORE?: KVNamespace; GOOGLE_PLACES_API_KEY?: string; GETADDRESS_API_KEY?: string };
type Stored = { settings: string; at: number; fares: StartingFares };

let incomplete: Stored | null = null;
let working: { settings: string; fares: Promise<StartingFares> } | null = null;

export const isStartingFaresPath = (path: string) => path === "/pricing/starting-fares" || path === "/api/pricing/starting-fares";

/** The first ordinary date and time, from a week ahead, at the lowest rate the settings charge. */
export function standardFareMoment(pricing: Pricing, now: Date): { date: string; time: string; rate: number } | null {
  const anyJourney = (pricing.specialDateFares ?? []).filter((rule) => rule.enabled).map((rule) => ({ ...rule, direction: "all" as const }));
  let best: { date: string; time: string; rate: number } | null = null;
  let ordinaryDays = 0;
  for (let ahead = 7; ahead < 120 && ordinaryDays < 7; ahead += 1) {
    const date = new Date(now.getTime() + ahead * DAY_MS).toISOString().slice(0, 10);
    const monthDay = date.slice(5);
    if (isBankHolidayPeriod(date) || monthDay >= "12-14" || monthDay <= "01-02") continue;
    const times = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, "0")}:30`);
    // Any special rule that day, for any place, and the day is not an ordinary one.
    if (times.some((time) => matchingSpecialDateFare(anyJourney, date, time, {}, []))) continue;
    ordinaryDays += 1;
    for (const time of times) {
      const rate = tripSurchargeRate(date, time, pricing);
      if (!best || rate < best.rate) best = { date, time, rate };
    }
  }
  return best;
}

async function startingFare(env: Env, pricing: Pricing, airport: StartingFareAirport, fromAirport: boolean, moment: { date: string; time: string }): Promise<number | null> {
  const place = SERVED_AIRPORTS.find((a) => a.code === airport)!.formattedAddress;
  // No TRACKING_STORE: see the note at the top. The settings are handed over instead.
  const quoteEnv = withQuoteInternals({ GOOGLE_PLACES_API_KEY: env.GOOGLE_PLACES_API_KEY, GETADDRESS_API_KEY: env.GETADDRESS_API_KEY }, { pricing, comparison: true });
  const quote = await priceWithMainQuoteTool(
    mainQuoteRequestBody({
      pickupAddress: fromAirport ? place : BELFAST_REFERENCE,
      dropoffAddress: fromAirport ? BELFAST_REFERENCE : place,
      airportCode: airport,
      fromAirport,
      returnJourney: false,
      outboundDate: moment.date,
      outboundTime: moment.time,
      passengers: 1,
      suitcases: 1,
      vehicleType: SALOON_VEHICLE,
    }),
    quoteEnv as MainQuoteEnv,
  );
  if (!quote.ok || quote.vehicleType !== SALOON_VEHICLE || quote.payload.emptyRunSavingGbp !== undefined) return null;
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

export async function workOutStartingFares(env: Env, pricing: Pricing, now: Date): Promise<StartingFares> {
  const fares = emptyStartingFares();
  const moment = standardFareMoment(pricing, now);
  if (!moment) return fares;
  await Promise.all(STARTING_FARE_AIRPORTS.flatMap((airport) => [false, true].map(async (fromAirport) => {
    const fare = await startingFare(env, pricing, airport, fromAirport, moment).catch(() => null);
    fares[airport][fromAirport ? "fromAirportGbp" : "toAirportGbp"] = fare;
  })));
  return fares;
}

export async function currentStartingFares(env: Env, now: Date = new Date()): Promise<StartingFares | null> {
  const store = env.TRACKING_STORE;
  if (!store) return null;
  const pricing = await getOwnerPricingSettings(store);
  // Version 1 is the built-in defaults: what a failed read returns. Never advertise those.
  if (!(pricing.version > 1)) return null;
  const settings = `${pricing.version}|${pricing.updatedAt}`;
  const usable = (kept: Stored | null, forMs: number) => kept?.settings === settings && now.getTime() - kept.at >= 0 && now.getTime() - kept.at < forMs;
  const kept = (await store.get(STARTING_FARES_KEY, "json").catch(() => null)) as Stored | null;
  if (kept && usable(kept, DAY_MS)) return parseStartingFares(kept.fares);
  if (incomplete && usable(incomplete, RETRY_AFTER_MS)) return incomplete.fares;
  if (working?.settings !== settings) {
    const fares = workOutStartingFares(env, pricing, now).then(async (found) => {
      const row: Stored = { settings, at: now.getTime(), fares: found };
      if (everyFareFound(found)) await store.put(STARTING_FARES_KEY, JSON.stringify(row), { expirationTtl: 2 * 24 * 60 * 60 }).catch(() => {});
      else incomplete = row;
      return found;
    }).finally(() => { if (working?.settings === settings) working = null; });
    working = { settings, fares };
  }
  return working!.fares;
}

export async function handleStartingFares(request: Request, env: Env, origin: string | null): Promise<Response> {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store", ...corsHeaders(origin) };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(origin) });
  if (request.method !== "GET") return new Response(JSON.stringify({ error: "Method not allowed" }), { status: 405, headers });
  const fares = await currentStartingFares(env).catch(() => null);
  return new Response(JSON.stringify(fares ? { ok: true, fares } : { ok: false }), { status: fares ? 200 : 503, headers });
}
