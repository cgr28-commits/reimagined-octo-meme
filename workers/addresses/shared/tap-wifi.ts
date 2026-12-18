/**
 * Complimentary guest Wi-Fi (owner request, 13 Dec 2026).
 *
 * The live hotspot password is entered in Owner Dashboard → Tap & Scan, stored in Worker KV and
 * never committed, logged or sent to analytics. Every automation here defaults to OFF.
 *
 * Eligibility is keyed by the permanent driver profile key a job is assigned to
 * (TrackingJobRecord.assignedDriverProfileKey), never by display name. For now at most one driver
 * (the owner) may be eligible; the list shape lets individual drivers — and later their own hotspot
 * credentials — be added without changing stored data.
 */

/** Public part: what the TAP page shows. */
export type TapWifiSettings = { enabled: boolean; ssid: string; password: string };

export type TapWifiEligibleDriver = {
  /** Permanent driver profile key (e.g. "owner"), as stored on the assigned job. */
  profileKey: string;
  /** Owner-facing label only; never used to decide eligibility. */
  label: string;
};

export type TapWifiInviteChannel = "email" | "whatsapp";

export type TapWifiInviteSettings = {
  /** Automatic invitation after Customer collected. */
  enabled: boolean;
  /**
   * How it is sent (owner, 13 Dec 2026: email instead of WhatsApp). Email is a service message
   * through the Email Centre; WhatsApp stays available but needs recorded opt-in before use.
   * Settings saved before this field existed read as "email".
   */
  channel: TapWifiInviteChannel;
  /** Minutes after Customer collected; default 5. */
  delayMinutes: number;
  eligibleDrivers: TapWifiEligibleDriver[];
};

export type TapWifiShortcutSettings = {
  /** Open an Apple Shortcut on the owner's iPhone after Customer collected is saved. */
  enabled: boolean;
  /** Shortcut name in the Shortcuts app. */
  name: string;
};

/** Everything the owner edits. Only `TapWifiSettings` fields are ever public. */
export type TapWifiOwnerSettings = TapWifiSettings & {
  invite: TapWifiInviteSettings;
  shortcut: TapWifiShortcutSettings;
};

export const TAP_WIFI_DEFAULT_SSID = "My Airport Taxi NI - Guest WIFI";
export const TAP_WIFI_DEFAULT_DELAY_MINUTES = 5;
export const TAP_WIFI_MIN_DELAY_MINUTES = 1;
export const TAP_WIFI_MAX_DELAY_MINUTES = 60;
/** Owner decision (13 Dec 2026): Colin only for now. Raise only with owner approval. */
export const TAP_WIFI_MAX_ELIGIBLE_DRIVERS = 1;
export const TAP_WIFI_DEFAULT_SHORTCUT_NAME = "Taxi WiFi";
export const TAP_WIFI_PAGE_URL = "https://www.myairporttaxini.co.uk/tap/";
export const TAP_WIFI_INVITE_TEMPLATE = "mat_guest_wifi" as const;

export const DEFAULT_TAP_WIFI: TapWifiSettings = {
  enabled: false,
  ssid: TAP_WIFI_DEFAULT_SSID,
  password: "",
};

export const DEFAULT_TAP_WIFI_OWNER: TapWifiOwnerSettings = {
  ...DEFAULT_TAP_WIFI,
  invite: { enabled: false, channel: "email", delayMinutes: TAP_WIFI_DEFAULT_DELAY_MINUTES, eligibleDrivers: [] },
  shortcut: { enabled: false, name: TAP_WIFI_DEFAULT_SHORTCUT_NAME },
};

/** Public settings (TAP page). Returns null when invalid. */
export function parseTapWifiSettings(value: unknown): TapWifiSettings | null {
  if (!value || typeof value !== "object") return null;
  const { enabled, ssid, password } = value as Partial<TapWifiSettings>;
  if (typeof enabled !== "boolean" || typeof ssid !== "string" || typeof password !== "string") return null;
  if (!ssid.trim() || new TextEncoder().encode(ssid).length > 32 || /[\x00-\x1f\x7f]/.test(ssid)) return null;
  if ((enabled || password.length > 0) && !/^[\x20-\x7e]{8,63}$/.test(password)) return null;
  return { enabled, ssid, password };
}

function normalizeProfileKey(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase().slice(0, 64) : "";
}

function parseInvite(value: unknown): TapWifiInviteSettings | null {
  if (value === undefined) return { ...DEFAULT_TAP_WIFI_OWNER.invite };
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<TapWifiInviteSettings>;
  const enabled = raw.enabled ?? false;
  const delay = raw.delayMinutes ?? TAP_WIFI_DEFAULT_DELAY_MINUTES;
  const channel = raw.channel ?? "email";
  if (typeof enabled !== "boolean") return null;
  if (channel !== "email" && channel !== "whatsapp") return null;
  if (typeof delay !== "number" || !Number.isInteger(delay)) return null;
  if (delay < TAP_WIFI_MIN_DELAY_MINUTES || delay > TAP_WIFI_MAX_DELAY_MINUTES) return null;
  const list = raw.eligibleDrivers ?? [];
  if (!Array.isArray(list) || list.length > TAP_WIFI_MAX_ELIGIBLE_DRIVERS) return null;
  const eligibleDrivers: TapWifiEligibleDriver[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") return null;
    const profileKey = normalizeProfileKey((entry as TapWifiEligibleDriver).profileKey);
    const label = String((entry as TapWifiEligibleDriver).label ?? "").trim().slice(0, 60);
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(profileKey)) return null;
    if (!eligibleDrivers.some((d) => d.profileKey === profileKey)) eligibleDrivers.push({ profileKey, label: label || profileKey });
  }
  // The invitation cannot be switched on without an eligible driver.
  if (enabled && eligibleDrivers.length === 0) return null;
  return { enabled, channel, delayMinutes: delay, eligibleDrivers };
}

function parseShortcut(value: unknown): TapWifiShortcutSettings | null {
  if (value === undefined) return { ...DEFAULT_TAP_WIFI_OWNER.shortcut };
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<TapWifiShortcutSettings>;
  const enabled = raw.enabled ?? false;
  const name = typeof raw.name === "string" ? raw.name.trim() : TAP_WIFI_DEFAULT_SHORTCUT_NAME;
  if (typeof enabled !== "boolean") return null;
  if (!name || name.length > 60 || /[\x00-\x1f\x7f]/.test(name)) return null;
  return { enabled, name };
}

/**
 * Owner settings. Accepts settings saved before the invitation existed (no `invite` /
 * `shortcut`), filling OFF defaults. Returns null when anything is invalid.
 */
export function parseTapWifiOwnerSettings(value: unknown): TapWifiOwnerSettings | null {
  const base = parseTapWifiSettings(value);
  if (!base) return null;
  const raw = value as Partial<TapWifiOwnerSettings>;
  const invite = parseInvite(raw.invite);
  const shortcut = parseShortcut(raw.shortcut);
  if (!invite || !shortcut) return null;
  return { ...base, invite, shortcut };
}

/** Only the TAP-page fields — never eligibility, delays or automation state. */
export function publicTapWifi(settings: TapWifiOwnerSettings): TapWifiSettings | null {
  return settings.enabled ? { enabled: true, ssid: settings.ssid, password: settings.password } : null;
}

/** Is this job's assigned driver eligible? Decided by permanent profile key only. */
export function tapWifiDriverEligible(
  settings: Pick<TapWifiOwnerSettings, "invite">,
  job: { assignedDriverProfileKey?: string | null; assignmentStatus?: string | null },
): boolean {
  const key = normalizeProfileKey(job.assignedDriverProfileKey);
  if (!key || job.assignmentStatus !== "accepted") return false;
  return settings.invite.eligibleDrivers.some((d) => d.profileKey === key);
}

/**
 * Is the Customer collected step offered to this job's driver?
 *
 * Owner (18 Dec 2026, issue #1233): Customer collected is a journey step in its own right, so it
 * no longer depends on the Guest Wi-Fi or invitation switches. It is offered on accepted jobs of
 * the eligible driver profile only; other drivers keep On the way → Arrived → Complete job.
 * Whether an invitation is scheduled is decided separately, at collection time, by
 * `tapWifiInviteActive` (Guest Wi-Fi AND automatic invitations both on).
 */
export function tapWifiCollectedStepEnabled(
  settings: Pick<TapWifiOwnerSettings, "invite">,
  job: { assignedDriverProfileKey?: string | null; assignmentStatus?: string | null },
): boolean {
  return tapWifiDriverEligible(settings, job);
}

/**
 * The `customerCollectedStep` flag for a driver job response (issue #1233). Settings that could
 * not be read count as off. Uses the tracking job's own assignment, the same record the Worker
 * checks before it accepts Customer collected, so the button and the server always agree.
 */
export function tapWifiCustomerCollectedFlag(
  settings: Pick<TapWifiOwnerSettings, "invite"> | null | undefined,
  job: { assignedDriverProfileKey?: string | null; assignmentStatus?: string | null },
): boolean {
  return settings ? tapWifiCollectedStepEnabled(settings, job) : false;
}

/**
 * Owner (13 Dec 2026): the Guest Wi-Fi master switch overrides the invitation switch.
 * With Guest Wi-Fi off, nothing is scheduled or sent, whatever the invitation switch says.
 */
export function tapWifiInviteActive(settings: Pick<TapWifiOwnerSettings, "enabled" | "invite">): boolean {
  return settings.enabled === true && settings.invite.enabled === true;
}

/** Shortcut runs only with Guest Wi-Fi on, its own switch on, and on an eligible driver's job. */
export function tapWifiShortcutActive(
  settings: Pick<TapWifiOwnerSettings, "enabled" | "invite" | "shortcut">,
  job: { assignedDriverProfileKey?: string | null; assignmentStatus?: string | null },
): boolean {
  return settings.enabled === true && settings.shortcut.enabled === true && tapWifiDriverEligible(settings, job);
}

/**
 * A customer asking for no more WhatsApp messages ("STOP", "unsubscribe", "opt out", "stop messaging").
 * Kept narrow on purpose: quote replies like "no thanks" or "booked elsewhere" are not opt-outs.
 */
export function isWhatsAppStopRequest(text: string | null | undefined): boolean {
  const t = String(text ?? "").trim().toLowerCase();
  if (!t) return false;
  if (/^(stop|stop all|stop please|please stop|unsubscribe|opt[\s-]?out)[\s.!]*$/.test(t)) return true;
  return /\b(unsubscribe|opt[\s-]?out|stop (messaging|messages|texting|sending)|no more (messages|whatsapps?))\b/.test(t);
}

/** "START" / "unstop" after a STOP: the customer opts back in. */
export function isWhatsAppStartRequest(text: string | null | undefined): boolean {
  return /^(start|unstop|resume)[\s.!]*$/i.test(String(text ?? "").trim());
}

/** Apple Shortcuts URL scheme. Opening it only asks iOS to run the named shortcut. */
export function tapWifiShortcutUrl(name: string): string {
  return "shortcuts://run-shortcut?name=" + encodeURIComponent(name);
}

/**
 * WhatsApp utility template text, exactly as the owner wrote it (13 Dec 2026). No variables, so
 * the message is identical for every customer. Not submitted to Meta until the owner approves.
 */
export const TAP_WIFI_INVITE_HEADER = "📶 Sit back, relax & stay connected";
export const TAP_WIFI_INVITE_BODY = [
  "We hope you’re enjoying your journey with My Airport Taxi NI.",
  "For your convenience, complimentary guest Wi-Fi is available during your journey.",
  "Simply select the button below or tap the NFC tag or scan the QR code on the back of your seat for Wi-Fi connection details.",
  "Enjoy your journey!",
].join("\n\n");
export const TAP_WIFI_INVITE_BUTTON = "Connect to Guest Wi-Fi";
