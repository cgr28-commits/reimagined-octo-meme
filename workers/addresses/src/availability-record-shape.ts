/** Whether a saved availability record is complete enough to decide a booking on (review of #1346, 27 Dec 2026). */
import {
  normalizeMinibusMinimumBookingNoticeHours,
  normalizeMinimumBookingNoticeHours,
  normalizeUnavailablePeriod,
} from "../shared/booking-notice";
import { normalizeSmartAvailabilityException, normalizeSmartAvailabilityRule } from "../shared/smart-availability";
import { normalizeSmartOpsConfig } from "../shared/smart-ops-config";

export type AvailabilityRecord = "smart-ops:state" | "booking:settings";
export type SavedRecord = { updatedAt: string } & Record<string, unknown>;

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * Loading a record silently drops an entry it does not understand and puts a default for a value it does not
 * understand: an unreadable block would count as no block. So each entry must come through loading unchanged.
 * Only what decides a time is compared: a note, or a field added later, never makes a record unusable.
 */
function unchanged(raw: unknown, loaded: object | null, required: string[], optional: string[]): boolean {
  if (!isObject(raw) || !loaded) return false;
  const after = loaded as Record<string, unknown>;
  const same = (key: string) => JSON.stringify(raw[key]) === JSON.stringify(after[key]);
  return required.every((key) => raw[key] !== undefined && same(key)) && optional.every((key) => raw[key] == null || same(key));
}

const every = (list: unknown, ok: (entry: never) => boolean): boolean => {
  if (!Array.isArray(list) || !list.every((entry) => ok(entry as never))) return false;
  const ids = list.map((entry) => (entry as { id?: unknown }).id);
  return new Set(ids).size === ids.length;
};

/** Never throws: a record that makes loading fail is not usable either. */
export function isUsableAvailabilityRecord(record: AvailabilityRecord, raw: unknown): raw is SavedRecord {
  try {
    if (!isObject(raw) || typeof raw.updatedAt !== "string" || !Number.isFinite(Date.parse(raw.updatedAt))) return false;
    if (record === "booking:settings")
      return (
        raw.minimumBookingNoticeHours === normalizeMinimumBookingNoticeHours(raw.minimumBookingNoticeHours as never) &&
        (raw.minibusMinimumBookingNoticeHours == null ||
          raw.minibusMinimumBookingNoticeHours === normalizeMinibusMinimumBookingNoticeHours(raw.minibusMinimumBookingNoticeHours as never)) &&
        every(raw.unavailablePeriods, (p) => unchanged(p, normalizeUnavailablePeriod(p), ["id", "startLocal", "endLocal"], ["mode", "resource"]))
      );
    return (
      isObject(raw.config) &&
      isObject(raw.config.flags) &&
      typeof raw.config.flags.smartAvailability === "boolean" &&
      unchanged(raw.config, normalizeSmartOpsConfig(raw.config as never), [], ["bookingClash"]) &&
      every(raw.rules, (r) =>
        unchanged(r, normalizeSmartAvailabilityRule(r), ["id", "enabled", "kind"], ["effect", "weekdays", "startTime", "endTime", "rangeStart", "rangeEnd", "date", "startLocal", "endLocal"]),
      ) &&
      every(raw.exceptions, (e) => unchanged(e, normalizeSmartAvailabilityException(e), ["id", "ruleId", "date", "kind"], ["startTime", "endTime"]))
    );
  } catch {
    return false;
  }
}
