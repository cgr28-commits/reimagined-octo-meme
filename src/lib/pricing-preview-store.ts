/**
 * Isolated Owner Pricing store for Vercel/local preview only.
 * Never talks to the Worker. Never writes production KV.
 */

import {
  defaultOwnerPricingSettings,
  diffOwnerPricingSettings,
  toPublicOwnerPricingConfig,
  validateOwnerPricingInput,
  type OwnerPricingAuditEntry,
  type OwnerPricingSettings,
  type PublicOwnerPricingConfig,
  businessClassInstantFromMiles,
} from "../../shared/owner-pricing-config";
import { hostnameIsPricingPreview } from "../../shared/pricing-preview-isolation";
import { MINIBUS_MAX_PASSENGERS } from "../../shared/passenger-limits";
import { postcodePricingIsEnabled } from "../../shared/postcode-pricing";

const SETTINGS_KEY = "matni:preview-pricing-settings";
const AUDIT_KEY = "matni:preview-pricing-audit";
const MAX_AUDIT = 40;

export function isBrowserPricingPreview(): boolean {
  if (typeof window !== "undefined") {
    return hostnameIsPricingPreview(window.location.hostname);
  }
  return (
    process.env.NEXT_PUBLIC_VERCEL_ENV === "preview" ||
    process.env.VERCEL_ENV === "preview" ||
    process.env.NODE_ENV === "development"
  );
}

export function previewMinibusQueryOverride(): boolean | null {
  if (typeof window === "undefined" || !isBrowserPricingPreview()) return null;
  const value = new URLSearchParams(window.location.search).get("previewMinibus");
  if (value === "1" || value === "on" || value === "true") return true;
  if (value === "0" || value === "off" || value === "false") return false;
  return null;
}

/**
 * Preview hosts only: ?previewSchedule=ask shows the quote tools as they are when a time-based
 * surcharge is on (date and time asked before the price); ?previewSchedule=later shows them as
 * they are with none on. Never read on the live site.
 */
export function previewScheduleUpFrontOverride(): boolean | null {
  if (typeof window === "undefined" || !isBrowserPricingPreview()) return null;
  const value = new URLSearchParams(window.location.search).get("previewSchedule");
  if (value === "ask" || value === "on" || value === "1") return true;
  if (value === "later" || value === "off" || value === "0") return false;
  return null;
}

/**
 * Preview hosts only: ?previewMinibusRequest=1 shows the 7 Seater as request-only, as the
 * owner's "7 Seater: request a personal quote" setting would, without changing live settings.
 */
export function previewMinibusRequestQuoteEnabled(): boolean {
  if (typeof window === "undefined" || !isBrowserPricingPreview()) return false;
  const value = new URLSearchParams(window.location.search).get("previewMinibusRequest");
  return value === "1" || value === "on" || value === "true";
}

export function previewMinibusQueryEnabled(): boolean {
  return previewMinibusQueryOverride() === true;
}

/** Only explicit pricing demos use isolated defaults; customer previews read public settings. */
export function hasPreviewPricingOverrides(): boolean {
  return isBrowserPricingPreview() && (
    readJson<OwnerPricingSettings>(SETTINGS_KEY) != null ||
    previewMinibusQueryOverride() != null ||
    (typeof window !== "undefined" && window.location.pathname.startsWith("/owner/pricing-preview"))
  );
}

/** Preview-only: prefill the real homepage quote so the customer UI can be reviewed. */
export function previewCustomerJourneyRequested(): boolean {
  if (typeof window === "undefined" || !isBrowserPricingPreview()) return false;
  const value = new URLSearchParams(window.location.search).get("previewJourney");
  return value === "1" || value === "bfs" || value === "true";
}

export function previewPartyFromQuery(): {
  passengers: number | null;
  suitcases: number | null;
} {
  if (typeof window === "undefined" || !isBrowserPricingPreview()) {
    return { passengers: null, suitcases: null };
  }
  const params = new URLSearchParams(window.location.search);
  const rawPassengers = params.get("previewPax");
  const rawSuitcases = params.get("previewBags");
  const passengers = rawPassengers == null || rawPassengers === "" ? NaN : Number(rawPassengers);
  const suitcases = rawSuitcases == null || rawSuitcases === "" ? NaN : Number(rawSuitcases);
  return {
    passengers:
      Number.isInteger(passengers) && passengers >= 1 && passengers <= MINIBUS_MAX_PASSENGERS
        ? passengers
        : null,
    suitcases:
      Number.isInteger(suitcases) && suitcases >= 0 && suitcases <= 5
        ? suitcases
        : null,
  };
}

function readJson<T>(key: string): T | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  if (typeof window === "undefined") return;
  window.sessionStorage.setItem(key, JSON.stringify(value));
}

export function readPreviewPricingState(): {
  settings: OwnerPricingSettings;
  defaults: OwnerPricingSettings;
  audit: OwnerPricingAuditEntry[];
} {
  const defaults = defaultOwnerPricingSettings();
  const stored = readJson<OwnerPricingSettings>(SETTINGS_KEY);
  const audit = readJson<OwnerPricingAuditEntry[]>(AUDIT_KEY);
  return {
    settings: stored && typeof stored === "object" ? stored : defaults,
    defaults,
    audit: Array.isArray(audit) ? audit.slice(0, MAX_AUDIT) : [],
  };
}

function persistPreviewState(
  settings: OwnerPricingSettings,
  audit: OwnerPricingAuditEntry[],
): {
  settings: OwnerPricingSettings;
  defaults: OwnerPricingSettings;
  audit: OwnerPricingAuditEntry[];
} {
  writeJson(SETTINGS_KEY, settings);
  writeJson(AUDIT_KEY, audit);
  return { settings, defaults: defaultOwnerPricingSettings(), audit };
}

export function savePreviewPricingState(
  input: OwnerPricingSettings,
  expectedVersion: number,
): {
  settings: OwnerPricingSettings;
  defaults: OwnerPricingSettings;
  audit: OwnerPricingAuditEntry[];
} {
  const current = readPreviewPricingState();
  if (
    Number.isInteger(expectedVersion) &&
    current.settings.updatedAt !== new Date(0).toISOString() &&
    expectedVersion !== current.settings.version
  ) {
    const error = new Error("Pricing was updated in another preview session. Refresh and try again.") as Error & {
      status?: number;
      code?: string;
    };
    error.status = 409;
    error.code = "stale_pricing_config";
    throw error;
  }
  const validated = validateOwnerPricingInput({ ...input, postcodeRules: input.postcodeRules ?? current.settings.postcodeRules ?? [], postcodePricingEnabled: input.postcodePricingEnabled ?? postcodePricingIsEnabled(current.settings.postcodePricingEnabled, current.settings.postcodeRules) });
  if (!validated.ok) {
    const error = new Error(validated.errors[0]?.message || "Pricing settings are invalid.") as Error & {
      status?: number;
      code?: string;
      errors?: Array<{ field: string; message: string }>;
    };
    error.status = 400;
    error.code = "invalid_pricing_config";
    error.errors = validated.errors;
    throw error;
  }
  const rawProfitability = (input as unknown as { profitability?: unknown }).profitability;
  const profitability =
    rawProfitability && typeof rawProfitability === "object" ? rawProfitability : undefined;
  const next: OwnerPricingSettings = {
    ...validated.settings,
    ...(profitability ? { profitability } : {}),
    version: current.settings.version + 1,
    updatedAt: new Date().toISOString(),
  } as OwnerPricingSettings;
  const changes = diffOwnerPricingSettings(current.settings, next);
  const audit =
    changes.length > 0
      ? [
          {
            id: `preview-${next.version}-${Date.now()}`,
            at: next.updatedAt,
            actor: "preview",
            version: next.version,
            changes,
          },
          ...current.audit,
        ].slice(0, MAX_AUDIT)
      : current.audit;
  return persistPreviewState(next, audit);
}

export function restorePreviewPricingState(expectedVersion: number): {
  settings: OwnerPricingSettings;
  defaults: OwnerPricingSettings;
  audit: OwnerPricingAuditEntry[];
} {
  const current = readPreviewPricingState();
  const restored = {
    ...defaultOwnerPricingSettings(new Date()),
    postcodeRules: current.settings.postcodeRules ?? [],
    postcodePricingEnabled: postcodePricingIsEnabled(current.settings.postcodePricingEnabled, current.settings.postcodeRules),
    minibus: {
      ...defaultOwnerPricingSettings().minibus,
      publicEnabled: current.settings.minibus.publicEnabled === true,
      requestQuote: current.settings.minibus.requestQuote === true,
    },
    executive: {
      ...defaultOwnerPricingSettings().executive,
      publicEnabled: current.settings.executive.publicEnabled !== false,
      requestQuote: current.settings.executive.requestQuote === true,
      instantFromMiles: businessClassInstantFromMiles(current.settings),
    },
    version: current.settings.version + 1,
    updatedAt: new Date().toISOString(),
  };
  void expectedVersion;
  const changes = diffOwnerPricingSettings(current.settings, restored);
  const audit =
    changes.length > 0
      ? [
          {
            id: `preview-${restored.version}-${Date.now()}`,
            at: restored.updatedAt,
            actor: "preview",
            version: restored.version,
            changes,
          },
          ...current.audit,
        ].slice(0, MAX_AUDIT)
      : current.audit;
  return persistPreviewState(restored, audit);
}

/**
 * Fresh preview sessions have no owner pricing snapshot. Live production
 * currently offers the customer 7-seater, so a blank preview must too.
 * A saved preview snapshot and ?previewMinibus=0|1 still win.
 */
function freshPreviewOffersPublicMinibus(): boolean {
  return readJson<OwnerPricingSettings>(SETTINGS_KEY) == null;
}

export function previewPublicPricingConfig(): PublicOwnerPricingConfig {
  const config = toPublicOwnerPricingConfig(readPreviewPricingState().settings);
  const override = previewMinibusQueryOverride();
  const publicEnabled =
    override != null
      ? override
      : freshPreviewOffersPublicMinibus()
        ? true
        : config.minibus.publicEnabled === true;
  if (publicEnabled === (config.minibus.publicEnabled === true)) return config;
  return {
    ...config,
    minibus: { ...config.minibus, publicEnabled },
  };
}
