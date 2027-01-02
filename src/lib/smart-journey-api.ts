/**
 * Owner-only Smart Journey calls (Stage 1c dashboard). Every call carries the owner key; the Worker
 * refuses anything without it. Read and owner-diary writes only: nothing here touches bookings,
 * prices, payments, customer availability or customer messages.
 *
 * The dashboard entry only appears when the build sets NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD=1
 * (isolated test builds). Production builds leave it unset, so the tool stays hidden until the
 * owner approves activation.
 */
import type { SmartJourneySettings, SjPlace, SjRoute } from "../../shared/smart-journey-core";
import type { SjCommitment, SjDayTotals, SjMovementChoice, SjSegment } from "../../shared/smart-journey-diary";
import type { SjEnquiryType, SjMatchResult } from "../../shared/smart-journey-match";
import type {
  SjManualJourney,
  SjOpportunityAssessment,
  SjOpportunityState,
  SjSavedOpportunity,
  SjStoredChoice,
  SjStoredPlace,
} from "../../shared/smart-journey-records";
import type { SjNoOffer, SjPricedOffer, SjPricingOverride, SjPricingSettings, SjOnwardSettings, SjVehicleClass } from "../../shared/smart-journey-pricing";
import { resolveWorkerBaseUrl } from "@/lib/worker-api";

export type { SmartJourneySettings, SjPlace, SjRoute, SjCommitment, SjDayTotals, SjMovementChoice, SjSegment };
export type { SjEnquiryType, SjMatchResult, SjManualJourney, SjSavedOpportunity, SjStoredChoice, SjStoredPlace };

export const SMART_JOURNEY_DASHBOARD_ENABLED = process.env.NEXT_PUBLIC_SMART_JOURNEY_DASHBOARD === "1";

const WORKER_BASE = resolveWorkerBaseUrl();

export class SmartJourneyError extends Error {
  status: number;
  errors: string[];
  constructor(message: string, status: number, errors: string[] = []) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

async function call<T>(path: string, ownerKey: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const response = await fetch(`${WORKER_BASE}/owner/smart-journey/${path}`, {
    method: init?.method ?? "GET",
    headers: { Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() },
    ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const body = (await response.json().catch(() => ({}))) as { error?: string; errors?: string[] };
  if (!response.ok) {
    const errors = Array.isArray(body.errors) ? body.errors : [];
    throw new SmartJourneyError(body.error || errors[0] || `Smart Journey request failed (${response.status})`, response.status, errors);
  }
  return body as T;
}

export type SjSettingsResponse = {
  activated: boolean;
  settings: SmartJourneySettings;
  defaults?: SmartJourneySettings;
  airportAssumption: string;
};

export type SjDiaryResponse = {
  from: string;
  to: string;
  base: SjPlace;
  settings: SmartJourneySettings;
  airportAssumption: string;
  labels: string;
  segments: SjSegment[];
  days: SjDayTotals[];
  otherDrivers: SjCommitment[];
  skipped: { id: string; reason: string }[];
  blocked: { startMs: number; endMs: number; label?: string }[];
};

export type SjJourneysResponse = { version: string | null; journeys: SjManualJourney[] };
export type SjJourneySaveResponse = { version: string; journey: SjManualJourney; availabilityWarning?: string };
export type SjChoicesResponse = { version: string | null; choices: Record<string, SjStoredChoice> };

export type SjOpportunityView = SjSavedOpportunity & {
  state: SjOpportunityState;
  changes: string[];
  current: SjOpportunityAssessment | null;
};

export type SjEnquiryInput = {
  from: SjStoredPlace;
  to: SjStoredPlace;
  date: string;
  time: string;
  type: SjEnquiryType;
  label?: string;
  note?: string;
};

export type SjRouteSketch = { points: [number, number][]; source: "road" | "straight_line_estimate" };

export type { SjPricingSettings, SjOnwardSettings, SjPricingOverride, SjPricedOffer, SjVehicleClass };

export type SjPricingResponse = {
  version: number;
  settings: SjPricingSettings;
  overrides: Record<string, SjPricingOverride>;
  /** Onward fares: their own switch and figures (22 Dec 2026). */
  onward?: SjOnwardSettings;
  onwardDefaults?: SjOnwardSettings;
  defaults?: SjPricingSettings;
  vehicles?: Record<SjVehicleClass, string>;
};

export type SjPricingCandidate = {
  movementId: string;
  driveKey: string | null;
  driveLabel: string;
  rating: "good" | "possible" | "no_fit";
  matchType: "full_route" | "partial_route";
  pickupMs: number | null;
  shiftMinutes: number | null;
  extraMiles: number | null;
  reasons: string[];
  override: SjPricingOverride | null;
  offer: SjPricedOffer | SjNoOffer;
};

export type SjPricingPreview = {
  /** How the Worker read the journey: the customer-offer rule, whatever type the panel sent. */
  enquiryType?: SjEnquiryType;
  fare: { normalFareGbp: number; airportChargesGbp: number; vehicle: SjVehicleClass; source: "entered" | "quote_tool" };
  offer: (SjPricedOffer & { movementId: string; driveKey: string | null; pickupMs: number | null; shiftMinutes: number | null }) | null;
  reason: string | null;
  candidates: SjPricingCandidate[];
  /** The onward fare for this journey, on or off (22 Dec 2026). */
  onward?: { enabled: boolean; offer: SjPricedOffer | null; reason: string | null; explanation: string[]; fit: { reasons: string[]; roiReturn: boolean; fullCostMiles: number } | null };
  note: string;
};

export type SjOverrideInput = {
  driveKey: string;
  clear?: boolean;
  noOffer?: boolean;
  discountPercent?: number | "";
  fixedFareGbp?: number | "";
  minimumPriceGbp?: number | "";
  extraCostsGbp?: number | "";
  label?: string;
  note?: string;
};

export type SjOffersSwitch = { enabled: boolean; updatedAt: string | null; allowedOnThisServer: boolean };
export type SjActivationStatus = { mode: "off" | "shadow" | "enforce"; manualJourneysProtected: number; lastSyncedAt: string | null };
export type SjActivationReport = {
  mode: "off" | "shadow" | "enforce";
  dryRun: boolean;
  paidBookings: { checked: number; claimed: number; clashes: string[] };
  openPaymentPages: { checked: number; held: number; clashes: string[] };
  manualJourneys: { claimed: number; released: number; clashes: string[] } | null;
};

async function callRoot<T>(path: string, ownerKey: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const response = await fetch(`${WORKER_BASE}${path}`, {
    method: init?.method ?? "GET",
    headers: { Accept: "application/json", "Content-Type": "application/json", "X-Owner-Key": ownerKey.trim() },
    ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const body = (await response.json().catch(() => ({}))) as { error?: string; errors?: string[] };
  if (!response.ok) {
    const errors = Array.isArray(body.errors) ? body.errors : [];
    throw new SmartJourneyError(body.error || errors[0] || `Request failed (${response.status})`, response.status, errors);
  }
  return body as T;
}

export type SjCorridorTown = { id: string; name: string; side: "north" | "south"; radiusKm: number; enabled: boolean };
export type SjCorridorPilot = {
  settings: { enabled: boolean; area?: "service" | "belfast_dublin"; emergencyStop: boolean; towns: SjCorridorTown[]; extraCostsGbp: number; shortNotice?: boolean; updatedAt: string | null };
  pilotLive: boolean;
  offersLive?: boolean;
  /**
   * The emergency stop as the reservation ledger holds it (one place, the same everywhere at once).
   * verified false: it could not be read just now, and pilot fares are refused until it can be.
   */
  /** After a stop: unpaid discounted payment pages closed (pages being paid are honoured). */
  unpaidDiscountedPages?: { checked: boolean; closed?: number; beingPaid?: number; notClosed?: number };
  central?: { verified: boolean; stopped: boolean | null; atMs: number | null; /** What this location's copy of the settings says. It can lag the ledger by up to a minute. */ settingsCopyStopped?: boolean };
  coverage?: { belfastSide: string[]; dublinSide: string[]; notIncluded: string[]; townsPartlyCovered: string[]; rules: string[] };
};
export type SjCorridorReport = {
  from: string;
  to: string;
  offersGenerated: number;
  offersDisplayed: number;
  acceptedBookings: number;
  acceptanceRatePercent: number | null;
  additionalRevenueGbp: number;
  customerSavingsGbp: number;
  extraMiles: number;
  emptyMilesSaved: number;
  estimatedContributionGbp: number;
  byDirection: Record<"southbound" | "northbound" | "local", { offers: number; displayed: number; accepted: number }>;
  testOffers?: { generated: number; displayed: number };
};

export const smartJourneyApi = {
  pilot: (k: string) => call<SjCorridorPilot>("pilot", k),
  savePilot: (k: string, body: { enabled?: boolean; area?: "service" | "belfast_dublin"; towns?: Array<{ id: string; enabled: boolean }>; extraCostsGbp?: number; shortNotice?: boolean }) =>
    call<SjCorridorPilot>("pilot", k, { method: "POST", body }),
  stopPilot: (k: string, resume = false) => call<SjCorridorPilot>("pilot/stop", k, { method: "POST", body: resume ? { resume: true } : {} }),
  pilotReport: (k: string, from: string, to: string) =>
    call<{ report: SjCorridorReport }>(`pilot/report?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, k),
  offersSwitch: (k: string) => call<SjOffersSwitch>("offers", k),
  setOffersSwitch: (k: string, enabled: boolean) => call<SjOffersSwitch>("offers", k, { method: "POST", body: { enabled } }),
  activationStatus: (k: string) => callRoot<SjActivationStatus>("/owner/reservations/activation", k),
  activate: (k: string, dryRun: boolean) => callRoot<SjActivationReport>("/owner/reservations/activation", k, { method: "POST", body: { dryRun } }),
  pricing: (k: string) => call<SjPricingResponse>("pricing", k),
  savePricing: (k: string, body: { settings?: Partial<SjPricingSettings>; onward?: Partial<SjOnwardSettings>; override?: SjOverrideInput; ifVersion?: number }) =>
    call<SjPricingResponse>("pricing", k, { method: "POST", body }),
  pricingPreview: (k: string, body: SjEnquiryInput & { vehicle: SjVehicleClass; passengers: number; suitcases: number; normalFareGbp?: number; airportChargesGbp?: number }) =>
    call<SjPricingPreview>("pricing/preview", k, { method: "POST", body }),
  settings: (k: string) => call<SjSettingsResponse>("settings", k),
  saveSettings: (k: string, body: { activated?: boolean; settings?: Partial<SmartJourneySettings> }) =>
    call<SjSettingsResponse>("settings", k, { method: "POST", body }),
  diary: (k: string, from: string, to: string) =>
    call<SjDiaryResponse>(`diary?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, k),
  journeys: (k: string) => call<SjJourneysResponse>("journeys", k),
  addJourney: (k: string, journey: Partial<SjManualJourney>) =>
    call<SjJourneySaveResponse>("journeys", k, { method: "POST", body: { journey } }),
  updateJourney: (k: string, journey: Partial<SjManualJourney>, ifVersion?: string | null) =>
    call<SjJourneySaveResponse>("journeys", k, { method: "PUT", body: { id: journey.id, journey, ...(ifVersion ? { ifVersion } : {}) } }),
  deleteJourney: (k: string, id: string) => call<{ version: string; deleted: string }>(`journeys?id=${encodeURIComponent(id)}`, k, { method: "DELETE" }),
  choices: (k: string) => call<SjChoicesResponse>("choices", k),
  setChoice: (k: string, body: { afterId: string; beforeId: string; choice: SjMovementChoice["choice"]; place?: SjStoredPlace }) =>
    call<{ version: string; key: string }>("choices", k, { method: "POST", body }),
  clearChoice: (k: string, key: string) => call<{ cleared: string }>(`choices?key=${encodeURIComponent(key)}`, k, { method: "DELETE" }),
  check: (k: string, enquiry: SjEnquiryInput) => call<{ result: SjMatchResult; airportAssumption: string }>("check", k, { method: "POST", body: enquiry }),
  opportunities: (k: string, includeArchived: boolean) =>
    call<{ opportunities: SjOpportunityView[]; airportAssumption: string }>(`opportunities${includeArchived ? "?include=archived" : ""}`, k),
  saveOpportunity: (k: string, enquiry: SjEnquiryInput) =>
    call<{ opportunity: SjSavedOpportunity }>("opportunities", k, { method: "POST", body: enquiry }),
  archiveOpportunity: (k: string, id: string, action: "archive" | "restore") =>
    call<{ opportunity: SjSavedOpportunity }>("opportunities", k, { method: "PATCH", body: { id, action } }),
  route: (k: string, from: { lat: number; lng: number }, to: { lat: number; lng: number }) =>
    call<SjRouteSketch>(`route?from=${from.lat},${from.lng}&to=${to.lat},${to.lng}`, k),
};
