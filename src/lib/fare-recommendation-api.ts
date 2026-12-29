/** Owner Dashboard client for private recommended fares. The owner key goes in the header only. */
import { buildOpenWebsiteFareBreakdown } from "@/components/QuoteFareTrust";
import { fetchPublicPricingConfig } from "@/lib/owner-pricing-api";
import { ESTATE_VEHICLE, EXECUTIVE_VEHICLE, MINIBUS_VEHICLE, SALOON_VEHICLE } from "@/lib/vehicle-selection";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import { DEFAULT_BUSINESS_CLASS_MINIMUM_FARE_GBP } from "../../shared/business-class-minimum";
import type { PublicOwnerPricingConfig } from "../../shared/owner-pricing-config";
import { postcodeFareHasPence } from "../../shared/postcode-pricing";
import { matchServedAirportCode } from "../../shared/served-airports";
import type {
  FareDecisionAction,
  FareDecisionEntry,
  FareDecisionState,
  RecommendationIssue,
  RecommendationOverrides,
  RecommendationSource,
  RecommendationVehicle,
} from "../../shared/fare-recommendation";

const BASE = resolveWorkerBaseUrl();

/** Mirrors the Worker's owner response (workers/addresses/src/owner-fare-recommendation.ts). */
export type FareRecommendationView = {
  recommendation: {
    status: "ready" | "incomplete" | "not_applicable";
    reason?: string;
    missing: RecommendationIssue[];
    checks: Array<RecommendationIssue & { confirm: boolean }>;
    notes: string[];
    party: { vehicle: RecommendationVehicle; vehicleCount: number } | null;
    known: { passengers: number | null; suitcases: number | null; vehicle: RecommendationVehicle | null; luggageText?: string; stops: string[]; airportAccess: boolean };
    journeys: Array<{
      key: string; label: string; pickup: string; dropoff: string; date: string; time: string; returnDate?: string; returnTime?: string;
      routeMiles: number | null; routeMinutes: number | null; farePerVehicleGbp: number; fareGbp: number;
      lines: Array<{ label: string; value: string }>;
      legs: Array<{ leg: string; date: string; time: string; rate: number; normalRate: number; premium: { kind: string; ruleName: string } | null }>;
    }>;
    recommendedFareGbp: number | null;
    returnDiscount?: { percent: number; savingGbp: number };
    incompleteFare: boolean;
    customerPrice: { gbp: number; differenceGbp: number | null; differencePercent: number | null } | null;
    decisionAllowed: boolean;
    premiumWording: string | null;
    pricingVersion: number | null;
    enquiryDigest: string;
    revision: string | null;
  };
  overrides: RecommendationOverrides;
  /** The customer's details changed, so the owner's earlier choices were not reused. */
  choicesDropped: boolean;
  decision: { version: number; current: FareDecisionEntry | null; state: FareDecisionState; settingsMoved: boolean };
};

export class FareRecommendationError extends Error {
  constructor(message: string, readonly code?: string, readonly view?: FareRecommendationView) {
    super(message);
  }
}

const headers = (ownerKey: string): HeadersInit => ({ Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() });

/** How long one answer is trusted. Every card shares it, so a long list asks once. */
export const AVAILABILITY_TTL_MS = 30_000;
let known: { key: string; on: boolean; at: number } | null = null;
let asking: { key: string; value: Promise<boolean> } | null = null;
const watchers = new Set<(on: boolean) => void>();

function settle(key: string, on: boolean): boolean {
  known = { key, on, at: Date.now() };
  for (const tell of watchers) tell(on);
  return on;
}

/**
 * Is the feature on for this owner key? Switched off or refused counts as no straight away. If the server can't be
 * reached, the last answer stands: losing signal must not wipe a price he is typing, and nothing can be saved offline.
 */
export function fareRecommendationsAvailable(ownerKey: string): Promise<boolean> {
  if (known?.key === ownerKey && Date.now() - known.at < AVAILABILITY_TTL_MS) return Promise.resolve(known.on);
  if (asking?.key === ownerKey) return asking.value;
  const last = known?.key === ownerKey && known.on;
  const value = fetch(`${BASE}/owner/fare-recommendation/status`, { headers: headers(ownerKey), cache: "no-store" })
    .then(async (r) => (r.status >= 500 ? last : settle(ownerKey, r.ok && (await r.json()).enabled === true)))
    .catch(() => last)
    .finally(() => {
      asking = null;
    });
  asking = { key: ownerKey, value };
  return value;
}

/** Keeps a card in step: asks again when the page is looked at and every half minute while it is open. */
export function watchFareRecommendations(ownerKey: string, tell: (on: boolean) => void): () => void {
  const ask = () => {
    if (document.visibilityState === "visible") void fareRecommendationsAvailable(ownerKey).then(tell);
  };
  watchers.add(tell);
  ask();
  const timer = window.setInterval(ask, AVAILABILITY_TTL_MS + 1000);
  window.addEventListener("focus", ask);
  document.addEventListener("visibilitychange", ask);
  return () => {
    watchers.delete(tell);
    window.clearInterval(timer);
    window.removeEventListener("focus", ask);
    document.removeEventListener("visibilitychange", ask);
  };
}

async function post(path: string, ownerKey: string, body: unknown): Promise<FareRecommendationView> {
  const response = await fetch(`${BASE}/owner/fare-recommendation${path}`, { method: "POST", headers: headers(ownerKey), cache: "no-store", body: JSON.stringify(body) });
  const data = (await response.json().catch(() => null)) as (FareRecommendationView & { error?: string; code?: string }) | null;
  // Switched off (404 with no code) or no longer allowed: take every card down at once.
  if (response.status === 401 || response.status === 403 || (response.status === 404 && !data?.code)) settle(ownerKey, false);
  if (!response.ok || !data?.recommendation) {
    throw new FareRecommendationError(data?.error ?? "Could not work out the fare. Try again.", data?.code, data?.recommendation ? data : undefined);
  }
  return data;
}

export type FareEnquiryRef = { source: RecommendationSource; reference: string };

export function fetchFareRecommendation(ownerKey: string, ref: FareEnquiryRef, overrides?: RecommendationOverrides, enquiryDigest?: string): Promise<FareRecommendationView> {
  return post("", ownerKey, { ...ref, ...(overrides ? { overrides, enquiryDigest } : {}) });
}

export function saveFareDecision(
  ownerKey: string,
  input: FareEnquiryRef & {
    action: FareDecisionAction; overrides: RecommendationOverrides; enquiryDigest: string; expectedVersion: number;
    expectedRevision: string | null; confirmedChecks: string[]; sellingFareGbp?: number; reason?: string;
  },
): Promise<FareRecommendationView> {
  return post("/decision", ownerKey, input);
}

/** Is the comparison with the website available? On its own at "check", and while the feature is on. */
export function fareCheckAvailable(ownerKey: string): Promise<boolean> {
  return fetch(`${BASE}/owner/fare-recommendation/check`, { headers: headers(ownerKey), cache: "no-store" }).then((r) => r.ok, () => false);
}

type Place = { address: string; placeId?: string };
export type FareCheckTrip = {
  from: string; to: string; vehicle: RecommendationVehicle; date: string; time: string; returnDate?: string; returnTime?: string;
  /** What this trip is here to test. It fails if the fare stops using it, so the check can't quietly lose its coverage. */
  tests?: "event" | "return" | "fixed" | "minimum";
};

/** The Worker's answer: both sides priced on the server, each with its own look-ups (owner-fare-recommendation.ts). */
export type FareCheckResponse = {
  recommended?: { ok: boolean; message?: string; fareGbp?: number; calculatorFareGbp?: number; routeMiles?: number | null; routeReused?: boolean; used?: Partial<Record<NonNullable<FareCheckTrip["tests"]>, boolean>> };
  website?: {
    ok: boolean; status?: number; reason?: string; message?: string; amount?: number; vehicleType?: string; returnJourney?: boolean; journeyFareGbp?: number; airportFixedCostsGbp?: number;
    dublinTollsGbp?: number; nightWeekendSurchargeGbp?: number; preserveBfsMinimumPence?: boolean; outboundOneWayBeforeAccessGbp?: number; returnOneWayBeforeAccessGbp?: number;
    routeMiles?: number | null; routeReused?: boolean;
  };
};
export type FareCheckSide = { gbp: number; miles: number | null };
export type FareCheckResult = {
  outcome: "pass" | "fail" | "not_comparable";
  /** Every reason it failed, in words. Empty when it passed. */
  reasons: string[];
  recommended: FareCheckSide | null;
  website: FareCheckSide | null;
};

const VEHICLE: Record<RecommendationVehicle, string> = { saloon: SALOON_VEHICLE, estate: ESTATE_VEHICLE, seven_seater: MINIBUS_VEHICLE, business: EXECUTIVE_VEHICLE };
/** Only these are ever quoted by hand. A saloon or estate with no website price is a failure. */
export const quotedByHand = (vehicle: RecommendationVehicle): boolean => vehicle === "business" || vehicle === "seven_seater";

const money = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const pence = (n: number): number => Math.round(n * 100);

/** What the customer would pay for this answer, worked out by the quote card's own function, with free airport access. */
function websitePayableGbp(trip: FareCheckTrip, site: NonNullable<FareCheckResponse["website"]>, pricing: PublicOwnerPricingConfig): number {
  const fixed = money(site.airportFixedCostsGbp) ? site.airportFixedCostsGbp : 0;
  const airport = (a: string) => matchServedAirportCode(a);
  const fromAirport = Boolean(airport(trip.from));
  return buildOpenWebsiteFareBreakdown({
    preserveFixedFarePence: site.preserveBfsMinimumPence === true || postcodeFareHasPence({
      enabled: pricing.postcodePricingEnabled, rules: pricing.postcodeRules, vehicle: VEHICLE[trip.vehicle], estateSupplement: pricing.estate.upliftGbp, returnJourney: Boolean(trip.returnDate),
      context: { address: fromAirport ? trip.to : trip.from, airportCode: airport(trip.from) ?? airport(trip.to) ?? "", fromAirport },
    }),
    journeyFareBeforeAirportAccessGbp: money(site.journeyFareGbp) ? site.journeyFareGbp : site.amount! - fixed,
    airportFixedCostsGbp: fixed, dublinTollsGbp: site.dublinTollsGbp ?? 0, nightWeekendSurchargeGbp: site.nightWeekendSurchargeGbp ?? 0,
    airportAccessChargeGbp: 0, outboundAirportAccessChargeGbp: 0, returnAirportAccessChargeGbp: 0,
    returnJourney: Boolean(trip.returnDate), returnDiscountRate: pricing.returnDiscount?.rate,
    ...(trip.vehicle === "business"
      ? { businessClassMinimumFareGbp: pricing.executive?.minimumFareGbp ?? DEFAULT_BUSINESS_CLASS_MINIMUM_FARE_GBP, outboundOneWayBeforeAccessGbp: site.outboundOneWayBeforeAccessGbp, returnOneWayBeforeAccessGbp: site.returnOneWayBeforeAccessGbp }
      : {}),
  }).finalAmountPayableGbp;
}

/** Pass needs everything to agree. Anything missing, refused, reused or different is a failure with its reason. */
export function judgeFareCheck(trip: FareCheckTrip, answer: FareCheckResponse, pricing: PublicOwnerPricingConfig): FareCheckResult {
  const { recommended: r, website: w } = answer;
  const reasons: string[] = [];
  const miles = (n: unknown) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null);
  const priced = r?.ok === true && money(r.fareGbp) && money(r.calculatorFareGbp);
  const recommended = priced ? { gbp: r.fareGbp!, miles: miles(r.routeMiles) } : null;
  if (!priced) reasons.push(r?.message ?? "No recommended fare.");
  else {
    if (recommended!.miles === null) reasons.push("The recommended fare has no mileage.");
    if (r.routeReused !== false) reasons.push("The recommended fare reused an earlier route, so it isn't an independent check.");
    if (trip.tests && r.used?.[trip.tests] !== true) reasons.push({ event: "The event rate wasn't used.", return: "It wasn't priced as a return.", fixed: "The fixed fare wasn't used.", minimum: "The airport minimum fare wasn't used." }[trip.tests]);
  }
  if (w?.ok !== true) {
    if (w && w.reason === "personal_quote_required" && quotedByHand(trip.vehicle)) {
      return { outcome: reasons.length ? "fail" : "not_comparable", reasons, recommended, website: null };
    }
    return { outcome: "fail", reasons: [...reasons, `The website gave no price${w?.message ? `: ${w.message}` : "."}`], recommended, website: null };
  }
  if (!money(w.amount)) return { outcome: "fail", reasons: [...reasons, "The website gave no price."], recommended, website: null };
  const website = { gbp: websitePayableGbp(trip, w, pricing), miles: miles(w.routeMiles) };
  if (w.vehicleType !== VEHICLE[trip.vehicle]) reasons.push("The website priced a different vehicle.");
  if (w.returnJourney !== Boolean(trip.returnDate)) reasons.push("The website priced a different journey type.");
  if (website.miles === null) reasons.push("The website's price has no mileage.");
  if (w.routeReused !== false) reasons.push("The website's price reused an earlier route.");
  if (recommended) {
    if (pence(recommended.gbp) !== pence(website.gbp)) reasons.push("The final prices differ.");
    if (pence(r!.calculatorFareGbp!) !== pence(w.amount)) reasons.push("The fares before rounding differ.");
    if (recommended.miles !== null && website.miles !== null && recommended.miles !== website.miles) reasons.push("The mileages differ.");
  }
  return { outcome: reasons.length ? "fail" : "pass", reasons, recommended, website };
}

export type FareCheckSummary = { passed: number; failed: number; notComparable: number; expected: number; ok: boolean };

/** The gate: every trip answered, none failed, and every saloon and estate trip passed. Never a smaller denominator. */
export function summariseFareCheck(trips: FareCheckTrip[], results: Array<FareCheckResult | undefined>): FareCheckSummary {
  const count = (o: FareCheckResult["outcome"]) => trips.filter((_, i) => results[i]?.outcome === o).length;
  const passed = count("pass"), notComparable = count("not_comparable");
  const expected = trips.filter((t) => !quotedByHand(t.vehicle)).length;
  const failed = trips.length - passed - notComparable;
  const standard = trips.every((t, i) => quotedByHand(t.vehicle) || results[i]?.outcome === "pass");
  return { passed, failed, notComparable, expected, ok: trips.length > 0 && failed === 0 && standard };
}

async function getJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE}${path}`, { cache: "no-store", ...init });
  const data = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || !data) throw new Error(data?.error ?? `The server answered ${response.status}.`);
  return data;
}

/** The first address in the website's own search, as a customer would pick it. Airports are sent by name. */
async function findPlace(search: string): Promise<Place> {
  if (matchServedAirportCode(search)) return { address: search };
  const first = (await getJson<{ suggestions?: Array<{ id: string; address: string }> }>(`/addresses?airport=A2A&q=${encodeURIComponent(search)}`)).suggestions?.[0];
  if (!first) throw new Error(`"${search}" was not found.`);
  const full = await getJson<{ address?: string }>(`/addresses?airport=A2A&id=${encodeURIComponent(first.id)}`);
  return { address: full.address || first.address, placeId: first.id };
}

/** Prices one trip both ways on the server and judges the two answers. A failure of any kind is a failed check. */
export async function checkFareAgainstWebsite(ownerKey: string, trip: FareCheckTrip): Promise<FareCheckResult> {
  try {
    const [from, to, pricing] = [await findPlace(trip.from), await findPlace(trip.to), await fetchPublicPricingConfig({ strict: true })];
    const returning = trip.returnDate && trip.returnTime ? { returnDate: trip.returnDate, returnTime: trip.returnTime } : {};
    const answer = await getJson<FareCheckResponse>("/owner/fare-recommendation/check", {
      method: "POST", headers: headers(ownerKey),
      body: JSON.stringify({ pickup: from.address, dropoff: to.address, pickupPlaceId: from.placeId, dropoffPlaceId: to.placeId, date: trip.date, time: trip.time, ...returning, passengers: 2, suitcases: 2, vehicle: trip.vehicle }),
    });
    return judgeFareCheck({ ...trip, from: from.address, to: to.address }, answer, pricing);
  } catch (error) {
    return { outcome: "fail", reasons: [error instanceof Error ? error.message : "It couldn't be checked."], recommended: null, website: null };
  }
}
