import {
  formatOwnerMorningStart,
  normalizeOwnerMorningStartTime,
  parseOwnerMorningStart,
  setOwnerMorningStart,
} from "../shared/owner-morning-start";
import { normalizeSaveQuoteSettings, parseSaveQuoteSettings, type SaveQuoteSettings } from "../shared/save-quote-settings";
import {
  defaultPostJourneyRequestSettings,
  normalizePostJourneyRequestSettings,
  parsePostJourneyRequestSettingsInput,
  type PostJourneyRequestSettings,
} from "../shared/post-journey-requests";
/**
 * Owner booking availability settings (KV).
 * Multiple unavailable periods — eligibility is computed on read (no expiry writes).
 */

import {
  clampShortNoticeLeadHours,
  generateUnavailablePeriodId,
  listActiveUnavailablePeriods,
  MINIMUM_BOOKING_NOTICE_HOURS,
  MINIMUM_SHORT_NOTICE_LEAD_HOURS,
  normalizeMinimumBookingNoticeHours,
  normalizeMinibusMinimumBookingNoticeHours,
  parseMinibusMinimumBookingNoticeHoursInput,
  normalizeCustomerPaymentWindowMinutes,
  normalizeShortNoticeConfirmationWindowHours,
  normalizeUnavailablePeriod,
  normalizeUnavailablePeriods,
  parseMinimumBookingNoticeHoursInput,
  parseMinimumShortNoticeLeadHoursInput,
  parseCustomerPaymentWindowMinutes,
  parseShortNoticeConfirmationWindowHoursInput,
  CUSTOMER_PAYMENT_WINDOW_MINUTES_DEFAULT,
  SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS,
  type UnavailablePeriod,
  type UnavailablePeriodInput,
} from "../shared/booking-notice";
import {
  defaultDepositCashSettings,
  normalizeDepositCashSettings,
  parseDepositCashSettingsInput,
  type DepositCashSettings,
} from "../shared/deposit-cash";
import { readAvailabilityRecord, saveAvailabilityRecord, type AvailabilityReadMode } from "./availability-settings-read";

export type BookingSettings = {
  saveQuote: SaveQuoteSettings;
  unavailablePeriods: UnavailablePeriod[];
  /** Owner-configured short-notice / minimum advance period. Defaults to 12. */
  minimumBookingNoticeHours: number;
  /**
   * 7-Seater minimum booking notice. Independent of minimumBookingNoticeHours.
   * Missing saved values fall back to 24.
   */
  minibusMinimumBookingNoticeHours: number;
  /** Minimum lead time before a short-notice request can be submitted. Defaults to 2. */
  minimumShortNoticeLeadHours: number;
  /** How long the owner has to confirm a short-notice request. Defaults to 1. Whole hours 1–4. */
  shortNoticeConfirmationWindowHours: number;
  /**
   * How long the customer has to pay after approval. Whole minutes from the
   * allowed list. Defaults to 60 when the saved document has no field.
   */
  customerPaymentWindowMinutes: number;
  /** Deposit + Cash — disabled by default; never trust the browser for these values. */
  depositCash: DepositCashSettings;
  /**
   * 20% deposit now, balance by card link 7 days before (pickups 30+ days away).
   * On unless the owner switches it off (dashboard switch, 15 Nov 2026).
   */
  cardBalanceDeposit: CardBalanceDepositSettings;
  /** Post-journey tip and Google review messages. Missing saved values use the defaults. */
  returnOffersEnabledSince?: string | null;
  postJourneyRequests: PostJourneyRequestSettings;
  /**
   * When short-notice approvals start again each morning, "HH:MM" UK time (04:00–11:00,
   * 15-minute steps). Default 07:00 — the earliest overnight-booked pickup is this plus the
   * 30-minute approval window. Owner Dashboard → Availability (11 Dec 2026).
   */
  ownerMorningStartTime: string;
  updatedAt: string;
};

export type CardBalanceDepositSettings = { enabled: boolean };

export function normalizeCardBalanceDepositSettings(raw: unknown): CardBalanceDepositSettings {
  const enabled = (raw as { enabled?: unknown } | null | undefined)?.enabled;
  return { enabled: enabled === false ? false : true };
}

const BOOKING_SETTINGS_KEY = "booking:settings";
const TTL = 60 * 60 * 24 * 365 * 5;
const MAX_PERIODS = 60;

export function defaultBookingSettings(): BookingSettings {
  return {
    unavailablePeriods: [],
    saveQuote: normalizeSaveQuoteSettings(null),
    minimumBookingNoticeHours: MINIMUM_BOOKING_NOTICE_HOURS,
    minibusMinimumBookingNoticeHours: normalizeMinibusMinimumBookingNoticeHours(undefined),
    minimumShortNoticeLeadHours: MINIMUM_SHORT_NOTICE_LEAD_HOURS,
    shortNoticeConfirmationWindowHours: SHORT_NOTICE_CONFIRMATION_WINDOW_HOURS,
    customerPaymentWindowMinutes: CUSTOMER_PAYMENT_WINDOW_MINUTES_DEFAULT,
    depositCash: defaultDepositCashSettings(),
    cardBalanceDeposit: { enabled: true },
    postJourneyRequests: defaultPostJourneyRequestSettings(),
    ownerMorningStartTime: normalizeOwnerMorningStartTime(undefined),
    updatedAt: new Date(0).toISOString(),
  };
}

/**
 * Normalize KV payload. Legacy `minimumOnlineNoticeHours` and
 * `automaticBookingsAvailableFrom` are ignored so only one gate remains.
 * Missing `minimumBookingNoticeHours` falls back to 12.
 */
export function normalizeBookingSettings(
  raw:
    | (Partial<BookingSettings> & {
        minimumOnlineNoticeHours?: number;
        automaticBookingsAvailableFrom?: string | null;
      })
    | null
    | undefined,
): BookingSettings {
  const minimumBookingNoticeHours = normalizeMinimumBookingNoticeHours(
    raw?.minimumBookingNoticeHours,
  );
  return {
    returnOffersEnabledSince: validOfferStart(raw?.returnOffersEnabledSince),
    unavailablePeriods: normalizeUnavailablePeriods(raw?.unavailablePeriods),
    saveQuote: normalizeSaveQuoteSettings(raw?.saveQuote),
    minimumBookingNoticeHours,
    minibusMinimumBookingNoticeHours: normalizeMinibusMinimumBookingNoticeHours(
      raw?.minibusMinimumBookingNoticeHours,
    ),
    minimumShortNoticeLeadHours: clampShortNoticeLeadHours(
      raw?.minimumShortNoticeLeadHours,
      minimumBookingNoticeHours,
    ),
    shortNoticeConfirmationWindowHours: normalizeShortNoticeConfirmationWindowHours(
      raw?.shortNoticeConfirmationWindowHours,
    ),
    customerPaymentWindowMinutes: normalizeCustomerPaymentWindowMinutes(
      raw?.customerPaymentWindowMinutes,
    ),
    depositCash: normalizeDepositCashSettings(
      (raw as { depositCash?: unknown } | null | undefined)?.depositCash ?? raw,
    ),
    cardBalanceDeposit: normalizeCardBalanceDepositSettings(
      (raw as { cardBalanceDeposit?: unknown } | null | undefined)?.cardBalanceDeposit,
    ),
    postJourneyRequests: normalizePostJourneyRequestSettings(
      (raw as { postJourneyRequests?: unknown } | null | undefined)?.postJourneyRequests,
    ),
    ownerMorningStartTime: normalizeOwnerMorningStartTime(raw?.ownerMorningStartTime),
    updatedAt: String(raw?.updatedAt ?? new Date().toISOString()),
  };
}

export async function getBookingSettings(store: KVNamespace, mode?: AvailabilityReadMode): Promise<BookingSettings> {
  // Throws when it is not known to be current: that is never the same as "no saved periods".
  const raw = await readAvailabilityRecord(store, BOOKING_SETTINGS_KEY, mode);
  if (!raw) return defaultBookingSettings();
  return normalizeBookingSettings(raw as Partial<BookingSettings>);
}

async function putBookingSettings(
  store: KVNamespace,
  // ownerMorningStartTime is optional here: every other update keeps the saved value.
  settings: Omit<BookingSettings, "ownerMorningStartTime"> & { ownerMorningStartTime?: string },
): Promise<BookingSettings> {
  const previous = await getBookingSettings(store, "latest");
  const normalized = normalizeBookingSettings({
    ...settings,
    returnOffersEnabledSince: settings.returnOffersEnabledSince === undefined
      ? previous.returnOffersEnabledSince : settings.returnOffersEnabledSince,
    postJourneyRequests: settings.postJourneyRequests ?? previous.postJourneyRequests,
    // Every other save keeps the saved morning start (only its own update changes it).
    ownerMorningStartTime: settings.ownerMorningStartTime ?? previous.ownerMorningStartTime,
    updatedAt: new Date().toISOString(),
  });
  // settings.updatedAt is the version the change was made to: if another change came first, this one is refused.
  return saveAvailabilityRecord(store, BOOKING_SETTINGS_KEY, settings.updatedAt, normalized, { expirationTtl: TTL });
}

/** Full replace (Owner UI). Write only on explicit save. Preserves notice hours. */
export async function saveBookingSettings(
  store: KVNamespace,
  settings: BookingSettings,
): Promise<BookingSettings> {
  const current = await getBookingSettings(store, "latest");
  const periods = normalizeUnavailablePeriods(settings.unavailablePeriods).slice(0, MAX_PERIODS);
  return putBookingSettings(store, {
    unavailablePeriods: periods,
    minimumBookingNoticeHours: normalizeMinimumBookingNoticeHours(
      settings.minimumBookingNoticeHours ?? current.minimumBookingNoticeHours,
    ),
    minibusMinimumBookingNoticeHours: current.minibusMinimumBookingNoticeHours,
    minimumShortNoticeLeadHours: clampShortNoticeLeadHours(
      settings.minimumShortNoticeLeadHours ?? current.minimumShortNoticeLeadHours,
      settings.minimumBookingNoticeHours ?? current.minimumBookingNoticeHours,
    ),
    shortNoticeConfirmationWindowHours: normalizeShortNoticeConfirmationWindowHours(
      settings.shortNoticeConfirmationWindowHours ?? current.shortNoticeConfirmationWindowHours,
    ),
    customerPaymentWindowMinutes: normalizeCustomerPaymentWindowMinutes(
      settings.customerPaymentWindowMinutes ?? current.customerPaymentWindowMinutes,
    ),
    depositCash: current.depositCash,
    cardBalanceDeposit: current.cardBalanceDeposit,
    saveQuote: current.saveQuote,
    postJourneyRequests: current.postJourneyRequests,
    updatedAt: current.updatedAt,
  });
}

export async function updateMinimumBookingNoticeHours(
  store: KVNamespace,
  hours: unknown,
): Promise<BookingSettings> {
  const parsed = parseMinimumBookingNoticeHoursInput(hours);
  if (parsed == null) {
    throw new Error("Short-notice period must be a whole number of hours between 1 and 48.");
  }
  const current = await getBookingSettings(store, "latest");
  if (parsed <= current.minimumShortNoticeLeadHours) {
    throw new Error(
      `Short-notice period must be longer than the minimum short-notice lead time (${current.minimumShortNoticeLeadHours} hours).`,
    );
  }
  return putBookingSettings(store, {
    unavailablePeriods: current.unavailablePeriods,
    minimumBookingNoticeHours: parsed,
    minibusMinimumBookingNoticeHours: current.minibusMinimumBookingNoticeHours,
    minimumShortNoticeLeadHours: current.minimumShortNoticeLeadHours,
    shortNoticeConfirmationWindowHours: current.shortNoticeConfirmationWindowHours,
    customerPaymentWindowMinutes: current.customerPaymentWindowMinutes,
    depositCash: current.depositCash,
    cardBalanceDeposit: current.cardBalanceDeposit,
    saveQuote: current.saveQuote,
    postJourneyRequests: current.postJourneyRequests,
    updatedAt: current.updatedAt,
  });
}

export async function updateMinibusMinimumBookingNoticeHours(
  store: KVNamespace,
  hours: unknown,
): Promise<BookingSettings> {
  const parsed = parseMinibusMinimumBookingNoticeHoursInput(hours);
  if (parsed == null) {
    throw new Error(
      "7-Seater minimum booking notice must be a whole number of hours between 1 and 72.",
    );
  }
  const current = await getBookingSettings(store, "latest");
  return putBookingSettings(store, {
    unavailablePeriods: current.unavailablePeriods,
    minimumBookingNoticeHours: current.minimumBookingNoticeHours,
    minibusMinimumBookingNoticeHours: parsed,
    minimumShortNoticeLeadHours: current.minimumShortNoticeLeadHours,
    shortNoticeConfirmationWindowHours: current.shortNoticeConfirmationWindowHours,
    customerPaymentWindowMinutes: current.customerPaymentWindowMinutes,
    depositCash: current.depositCash,
    cardBalanceDeposit: current.cardBalanceDeposit,
    saveQuote: current.saveQuote,
    postJourneyRequests: current.postJourneyRequests,
    updatedAt: current.updatedAt,
  });
}

/** Owner Dashboard → Availability: when short-notice approvals start each morning. */
export async function updateOwnerMorningStartTime(store: KVNamespace, value: unknown): Promise<BookingSettings> {
  const minutes = parseOwnerMorningStart(value);
  if (minutes == null) {
    throw new Error("Morning start time must be between 04:00 and 11:00, in 15-minute steps.");
  }
  const current = await getBookingSettings(store, "latest");
  return putBookingSettings(store, { ...current, ownerMorningStartTime: formatOwnerMorningStart(minutes) });
}

/** Load the saved morning start into the shared time rules (cached ~60s per Worker instance). */
let morningStartLoadedAt = 0;
export async function applyOwnerMorningStart(store: KVNamespace | undefined, now = Date.now()): Promise<void> {
  if (!store || now - morningStartLoadedAt < 60_000) return;
  try {
    const settings = await getBookingSettings(store, "mirror");
    setOwnerMorningStart(settings.ownerMorningStartTime);
    morningStartLoadedAt = now;
  } catch {
    // Keep the last value (07:00 at worst); never block a request on this.
  }
}

export async function updateMinimumShortNoticeLeadHours(
  store: KVNamespace,
  hours: unknown,
): Promise<BookingSettings> {
  const parsed = parseMinimumShortNoticeLeadHoursInput(hours);
  if (parsed == null) {
    throw new Error(
      "Minimum short-notice lead time must be a whole number of hours between 1 and 47.",
    );
  }
  const current = await getBookingSettings(store, "latest");
  if (parsed >= current.minimumBookingNoticeHours) {
    throw new Error(
      `Minimum short-notice lead time must be lower than the short-notice period (${current.minimumBookingNoticeHours} hours).`,
    );
  }
  return putBookingSettings(store, {
    unavailablePeriods: current.unavailablePeriods,
    minimumBookingNoticeHours: current.minimumBookingNoticeHours,
    minibusMinimumBookingNoticeHours: current.minibusMinimumBookingNoticeHours,
    minimumShortNoticeLeadHours: parsed,
    shortNoticeConfirmationWindowHours: current.shortNoticeConfirmationWindowHours,
    customerPaymentWindowMinutes: current.customerPaymentWindowMinutes,
    depositCash: current.depositCash,
    cardBalanceDeposit: current.cardBalanceDeposit,
    saveQuote: current.saveQuote,
    postJourneyRequests: current.postJourneyRequests,
    updatedAt: current.updatedAt,
  });
}

export async function updateDepositCashSettings(
  store: KVNamespace,
  raw: unknown,
): Promise<BookingSettings> {
  const parsed = parseDepositCashSettingsInput(raw);
  const current = await getBookingSettings(store, "latest");
  return putBookingSettings(store, {
    unavailablePeriods: current.unavailablePeriods,
    minimumBookingNoticeHours: current.minimumBookingNoticeHours,
    minibusMinimumBookingNoticeHours: current.minibusMinimumBookingNoticeHours,
    minimumShortNoticeLeadHours: current.minimumShortNoticeLeadHours,
    shortNoticeConfirmationWindowHours: current.shortNoticeConfirmationWindowHours,
    customerPaymentWindowMinutes: current.customerPaymentWindowMinutes,
    depositCash: parsed,
    cardBalanceDeposit: current.cardBalanceDeposit,
    saveQuote: current.saveQuote,
    postJourneyRequests: current.postJourneyRequests,
    updatedAt: current.updatedAt,
  });
}

export async function updateShortNoticeConfirmationWindowHours(
  store: KVNamespace,
  hours: unknown,
): Promise<BookingSettings> {
  const parsed = parseShortNoticeConfirmationWindowHoursInput(hours);
  if (parsed == null) {
    throw new Error(
      "Short-notice confirmation window must be a whole number of hours between 1 and 4.",
    );
  }
  const current = await getBookingSettings(store, "latest");
  return putBookingSettings(store, {
    unavailablePeriods: current.unavailablePeriods,
    minimumBookingNoticeHours: current.minimumBookingNoticeHours,
    minibusMinimumBookingNoticeHours: current.minibusMinimumBookingNoticeHours,
    minimumShortNoticeLeadHours: current.minimumShortNoticeLeadHours,
    shortNoticeConfirmationWindowHours: parsed,
    customerPaymentWindowMinutes: current.customerPaymentWindowMinutes,
    depositCash: current.depositCash,
    cardBalanceDeposit: current.cardBalanceDeposit,
    saveQuote: current.saveQuote,
    postJourneyRequests: current.postJourneyRequests,
    updatedAt: current.updatedAt,
  });
}

export async function updateCustomerPaymentWindowMinutes(
  store: KVNamespace,
  minutes: unknown,
): Promise<BookingSettings> {
  const parsed = parseCustomerPaymentWindowMinutes(minutes);
  if (parsed == null) {
    throw new Error(
      "Customer payment window must be 15, 30, 45, 60, 90, 120, 180, or 240 minutes.",
    );
  }
  const current = await getBookingSettings(store, "latest");
  return putBookingSettings(store, {
    unavailablePeriods: current.unavailablePeriods,
    minimumBookingNoticeHours: current.minimumBookingNoticeHours,
    minibusMinimumBookingNoticeHours: current.minibusMinimumBookingNoticeHours,
    minimumShortNoticeLeadHours: current.minimumShortNoticeLeadHours,
    shortNoticeConfirmationWindowHours: current.shortNoticeConfirmationWindowHours,
    customerPaymentWindowMinutes: parsed,
    depositCash: current.depositCash,
    cardBalanceDeposit: current.cardBalanceDeposit,
    saveQuote: current.saveQuote,
    postJourneyRequests: current.postJourneyRequests,
    updatedAt: current.updatedAt,
  });
}

export async function addUnavailablePeriod(
  store: KVNamespace,
  input: UnavailablePeriodInput,
): Promise<{ settings: BookingSettings; period: UnavailablePeriod }> {
  const now = new Date();
  const period = normalizeUnavailablePeriod(
    { ...input, id: input.id || generateUnavailablePeriodId(now) },
    now,
  );
  if (!period) {
    throw new Error("Invalid unavailable period — check start/end date and time.");
  }
  const current = await getBookingSettings(store, "latest");
  if (current.unavailablePeriods.length >= MAX_PERIODS) {
    throw new Error(`Maximum of ${MAX_PERIODS} unavailable periods reached.`);
  }
  const settings = await putBookingSettings(store, {
    unavailablePeriods: [...current.unavailablePeriods, period],
    minimumBookingNoticeHours: current.minimumBookingNoticeHours,
    minibusMinimumBookingNoticeHours: current.minibusMinimumBookingNoticeHours,
    minimumShortNoticeLeadHours: current.minimumShortNoticeLeadHours,
    shortNoticeConfirmationWindowHours: current.shortNoticeConfirmationWindowHours,
    customerPaymentWindowMinutes: current.customerPaymentWindowMinutes,
    depositCash: current.depositCash,
    cardBalanceDeposit: current.cardBalanceDeposit,
    saveQuote: current.saveQuote,
    postJourneyRequests: current.postJourneyRequests,
    updatedAt: current.updatedAt,
  });
  return { settings, period };
}

export async function updateUnavailablePeriod(
  store: KVNamespace,
  id: string,
  input: UnavailablePeriodInput,
): Promise<{ settings: BookingSettings; period: UnavailablePeriod }> {
  const now = new Date();
  const trimmedId = id.trim();
  if (!trimmedId) throw new Error("Missing period id.");
  const current = await getBookingSettings(store, "latest");
  const existing = current.unavailablePeriods.find((entry) => entry.id === trimmedId);
  if (!existing) throw new Error("Unavailable period not found.");
  const period = normalizeUnavailablePeriod(
    {
      ...input,
      id: trimmedId,
      createdAt: existing.createdAt,
      updatedAt: now.toISOString(),
    },
    now,
  );
  if (!period) {
    throw new Error("Invalid unavailable period — check start/end date and time.");
  }
  const settings = await putBookingSettings(store, {
    unavailablePeriods: current.unavailablePeriods.map((entry) =>
      entry.id === trimmedId ? period : entry,
    ),
    minimumBookingNoticeHours: current.minimumBookingNoticeHours,
    minibusMinimumBookingNoticeHours: current.minibusMinimumBookingNoticeHours,
    minimumShortNoticeLeadHours: current.minimumShortNoticeLeadHours,
    shortNoticeConfirmationWindowHours: current.shortNoticeConfirmationWindowHours,
    customerPaymentWindowMinutes: current.customerPaymentWindowMinutes,
    depositCash: current.depositCash,
    cardBalanceDeposit: current.cardBalanceDeposit,
    saveQuote: current.saveQuote,
    postJourneyRequests: current.postJourneyRequests,
    updatedAt: current.updatedAt,
  });
  return { settings, period };
}

export async function deleteUnavailablePeriod(
  store: KVNamespace,
  id: string,
): Promise<BookingSettings> {
  const trimmedId = id.trim();
  if (!trimmedId) throw new Error("Missing period id.");
  const current = await getBookingSettings(store, "latest");
  const next = current.unavailablePeriods.filter((entry) => entry.id !== trimmedId);
  if (next.length === current.unavailablePeriods.length) {
    throw new Error("Unavailable period not found.");
  }
  return putBookingSettings(store, {
    unavailablePeriods: next,
    minimumBookingNoticeHours: current.minimumBookingNoticeHours,
    minibusMinimumBookingNoticeHours: current.minibusMinimumBookingNoticeHours,
    minimumShortNoticeLeadHours: current.minimumShortNoticeLeadHours,
    shortNoticeConfirmationWindowHours: current.shortNoticeConfirmationWindowHours,
    customerPaymentWindowMinutes: current.customerPaymentWindowMinutes,
    depositCash: current.depositCash,
    cardBalanceDeposit: current.cardBalanceDeposit,
    saveQuote: current.saveQuote,
    postJourneyRequests: current.postJourneyRequests,
    updatedAt: current.updatedAt,
  });
}

/** Read-only view helpers for Owner API (no writes). */
export function bookingSettingsPublicView(settings: BookingSettings, now = new Date()) {
  const active = listActiveUnavailablePeriods(settings.unavailablePeriods, now);
  return {
    ...settings,
    activeUnavailablePeriods: active,
    activeCount: active.length,
  };
}

export async function updateSaveQuoteSettings(store: KVNamespace, raw: unknown): Promise<BookingSettings> {
  const saveQuote = parseSaveQuoteSettings(raw);
  return putBookingSettings(store, { ...await getBookingSettings(store, "latest"), saveQuote });
}

export async function updateCardBalanceDepositSettings(
  store: KVNamespace,
  raw: unknown,
): Promise<BookingSettings> {
  const enabled = (raw as { enabled?: unknown } | null | undefined)?.enabled;
  if (typeof enabled !== "boolean") {
    throw new Error("Choose on or off for the 20% deposit.");
  }
  const current = await getBookingSettings(store, "latest");
  return putBookingSettings(store, {
    ...current,
    cardBalanceDeposit: { enabled },
  });
}

export async function updatePostJourneyRequestSettings(
  store: KVNamespace,
  raw: unknown,
): Promise<BookingSettings> {
  const postJourneyRequests = parsePostJourneyRequestSettingsInput(raw);
  const current = await getBookingSettings(store, "latest");
  return putBookingSettings(store, {
    ...current,
    postJourneyRequests,
  });
}


function validOfferStart(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value ? value : null;
}

export async function updateReturnOfferEmails(store: KVNamespace, enabled: unknown) {
  if (typeof enabled !== "boolean") throw new Error("Choose on or off for return offers.");
  const current = await getBookingSettings(store, "latest");
  return putBookingSettings(store, {
    ...current,
    returnOffersEnabledSince: enabled ? current.returnOffersEnabledSince ?? new Date().toISOString() : null,
  });
}
