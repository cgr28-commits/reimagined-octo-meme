import { ALERT_KINDS, type AlertKind } from "./contract";

/** Proposed "Glasses" section of the Owner Dashboard. Everything ships OFF. */
export type GlassesSettings = {
  enabled: boolean;
  readOnly: boolean;
  eligibleDriverKeys: string[];
  alerts: Record<AlertKind, boolean>;
  showFinancials: boolean;
  showCustomerDetails: boolean;
  refreshSeconds: number;
  concealAfterSeconds: number;
};

const everyAlert = (on: boolean) =>
  Object.fromEntries(Object.keys(ALERT_KINDS).map((k) => [k, on])) as Record<AlertKind, boolean>;

export const REFRESH_CHOICES = [30, 60, 120, 300] as const;
export const CONCEAL_CHOICES = [30, 60, 120] as const;

export const DEFAULT_GLASSES_SETTINGS: GlassesSettings = {
  enabled: false,
  readOnly: true,
  eligibleDriverKeys: [],
  alerts: everyAlert(false),
  showFinancials: false,
  showCustomerDetails: false,
  refreshSeconds: 60,
  concealAfterSeconds: 60,
};

const pick = (value: unknown, choices: readonly number[], fallback: number) =>
  choices.includes(Number(value)) ? Number(value) : fallback;

/** Anything missing or malformed falls back to the safe (off) value. */
export function normalizeGlassesSettings(raw: unknown): GlassesSettings {
  const s = (raw && typeof raw === "object" ? raw : {}) as Partial<GlassesSettings>;
  const d = DEFAULT_GLASSES_SETTINGS;
  const alerts = everyAlert(false);
  for (const key of Object.keys(alerts) as AlertKind[]) alerts[key] = s.alerts?.[key] === true;
  return {
    enabled: s.enabled === true,
    readOnly: s.readOnly !== false,
    eligibleDriverKeys: Array.isArray(s.eligibleDriverKeys)
      ? [...new Set(s.eligibleDriverKeys.map((k) => String(k).trim().toLowerCase()).filter(Boolean))]
      : [],
    alerts,
    showFinancials: s.showFinancials === true,
    showCustomerDetails: s.showCustomerDetails === true,
    refreshSeconds: pick(s.refreshSeconds, REFRESH_CHOICES, d.refreshSeconds),
    concealAfterSeconds: pick(s.concealAfterSeconds, CONCEAL_CHOICES, d.concealAfterSeconds),
  };
}

/** The simulator's starting point, so there is something to look at. Never used as a default. */
export const DEMO_GLASSES_SETTINGS: GlassesSettings = {
  ...DEFAULT_GLASSES_SETTINGS,
  enabled: true,
  eligibleDriverKeys: ["sam"],
  alerts: everyAlert(true),
  showFinancials: true,
  showCustomerDetails: true,
};
