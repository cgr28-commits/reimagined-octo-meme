/** Owner Dashboard client for private recommended fares. The owner key goes in the header only. */
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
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
      legs: Array<{ leg: string; rate: number; normalRate: number; premium: { kind: string; ruleName: string } | null }>;
    }>;
    recommendedFareGbp: number | null;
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
export type FareCheckTrip = { from: string; to: string; vehicle: RecommendationVehicle; date: string; time: string; returnDate?: string; returnTime?: string };
export type FareCheckResult = { recommendedGbp: number; recommendedMiles: number | null; websiteGbp: number | null; websiteMiles: number | null; agrees: boolean | null };

/** The first address in the website's own search, as a customer would pick it. Airports are sent by name. */
async function findPlace(search: string): Promise<Place> {
  if (search.endsWith(")")) return { address: search };
  const found = (await (await fetch(`${BASE}/addresses?q=${encodeURIComponent(search)}`)).json()) as { suggestions?: Array<{ id: string; address: string }> };
  const first = found.suggestions?.[0];
  if (!first) throw new Error(`"${search}" was not found.`);
  const full = (await (await fetch(`${BASE}/addresses?id=${encodeURIComponent(first.id)}`)).json()) as { address?: string };
  return { address: full.address || first.address, placeId: first.id };
}

/**
 * Prices one trip both ways. The recommended fare is asked for first, so it does its own address and route look-ups.
 * The website is then asked exactly as a customer's browser asks it, with no owner key.
 */
export async function checkFareAgainstWebsite(ownerKey: string, trip: FareCheckTrip): Promise<FareCheckResult> {
  const [from, to] = [await findPlace(trip.from), await findPlace(trip.to)];
  const returning = trip.returnDate && trip.returnTime ? { returnDate: trip.returnDate, returnTime: trip.returnTime } : {};
  const own = await fetch(`${BASE}/owner/fare-recommendation/check`, {
    method: "POST", headers: headers(ownerKey), cache: "no-store",
    body: JSON.stringify({ pickup: from.address, dropoff: to.address, pickupPlaceId: from.placeId, dropoffPlaceId: to.placeId, date: trip.date, time: trip.time, ...returning, passengers: 2, suitcases: 2, vehicle: trip.vehicle }),
  });
  const r = (await own.json()) as { error?: string; missing?: RecommendationIssue[]; recommendedFareGbp?: number | null; journeys?: Array<{ calculatorFareGbp: number; routeMiles: number | null }> };
  const journey = r.journeys?.[0];
  if (!own.ok || r.recommendedFareGbp == null || !journey) throw new Error(r.error ?? r.missing?.[0]?.message ?? "No recommended fare.");
  const site = (await (
    await fetch(`${BASE}/quote/calculate`, {
      method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store",
      body: JSON.stringify({
        pickupAddress: from.address, dropoffAddress: to.address, pickupPlaceId: from.placeId, dropoffPlaceId: to.placeId,
        returnJourney: Boolean(trip.returnDate), journeyMode: trip.returnDate ? "return" : "one-way", outboundDate: trip.date, outboundTime: trip.time, returnDate: "", returnTime: "", ...returning,
        passengers: 2, suitcases: 2, vehicleType: { saloon: "Saloon", estate: "Estate", seven_seater: "Minibus", business: "Executive" }[trip.vehicle], quoteProtocol: "optional-terminal-access-v4",
      }),
    })
  ).json()) as { ok?: boolean; reason?: string; code?: string; message?: string; amount?: number; preserveBfsMinimumPence?: boolean; diagnostics?: { routeMiles?: number } };
  const base = { recommendedGbp: r.recommendedFareGbp, recommendedMiles: journey.routeMiles };
  if (!site.ok || site.amount === undefined) {
    // Vehicles the owner prices by hand have no website price. Anything else is a failed check, not a match.
    if ((site.reason ?? site.code) === "personal_quote_required") return { ...base, websiteGbp: null, websiteMiles: null, agrees: null };
    throw new Error(site.message ?? "The website gave no price.");
  }
  const websiteMiles = site.diagnostics?.routeMiles ?? null;
  return { ...base, websiteGbp: site.preserveBfsMinimumPence ? site.amount : Math.round(site.amount), websiteMiles, agrees: Math.abs(site.amount - journey.calculatorFareGbp) < 0.005 && websiteMiles === journey.routeMiles };
}
