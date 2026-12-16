/** Owner Dashboard client for private recommended fares. The owner key goes in the header only. */
import { resolveWorkerBaseUrl } from "@/lib/worker-api";
import type {
  FareDecisionAction,
  FareDecisionEntry,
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
    fingerprint: string;
  };
  overrides: RecommendationOverrides;
  decision: { version: number; current: FareDecisionEntry | null; state: "none" | "current" | "journey_changed" | "fare_changed" };
};

export class FareRecommendationError extends Error {
  constructor(message: string, readonly code?: string, readonly view?: FareRecommendationView) {
    super(message);
  }
}

const headers = (ownerKey: string): HeadersInit => ({ Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() });

let enabled: { key: string; value: Promise<boolean> } | null = null;

/** Asked once per dashboard visit. Anything but a clear yes hides the card. */
export function fareRecommendationsAvailable(ownerKey: string): Promise<boolean> {
  if (enabled?.key === ownerKey) return enabled.value;
  const value = fetch(`${BASE}/owner/fare-recommendation/status`, { headers: headers(ownerKey), cache: "no-store" })
    .then(async (r) => r.ok && (await r.json()).enabled === true)
    .catch(() => false);
  enabled = { key: ownerKey, value };
  void value.then((ok) => {
    if (!ok && enabled?.value === value) enabled = null;
  });
  return value;
}

async function post(path: string, ownerKey: string, body: unknown): Promise<FareRecommendationView> {
  const response = await fetch(`${BASE}/owner/fare-recommendation${path}`, { method: "POST", headers: headers(ownerKey), cache: "no-store", body: JSON.stringify(body) });
  const data = (await response.json().catch(() => null)) as (FareRecommendationView & { error?: string; code?: string }) | null;
  if (!response.ok || !data?.recommendation) {
    throw new FareRecommendationError(data?.error ?? "Could not work out the fare. Try again.", data?.code, data?.recommendation ? data : undefined);
  }
  return data;
}

export type FareEnquiryRef = { source: RecommendationSource; reference: string };

export function fetchFareRecommendation(ownerKey: string, ref: FareEnquiryRef, overrides?: RecommendationOverrides): Promise<FareRecommendationView> {
  return post("", ownerKey, { ...ref, ...(overrides ? { overrides } : {}) });
}

export function saveFareDecision(
  ownerKey: string,
  input: FareEnquiryRef & {
    action: FareDecisionAction; overrides: RecommendationOverrides; expectedVersion: number; expectedFingerprint: string;
    expectedRecommendedFareGbp: number | null; confirmedChecks: string[]; sellingFareGbp?: number; reason?: string;
  },
): Promise<FareRecommendationView> {
  return post("/decision", ownerKey, input);
}
