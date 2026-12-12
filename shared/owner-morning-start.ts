/**
 * Owner's morning start time (Owner Dashboard → Availability, 11 Dec 2026).
 *
 * Short-notice bookings need the owner's approval, and nobody approves overnight. This is
 * the time the approval clock starts again each morning (was fixed at 07:00). With the
 * 30-minute approval window, a 07:00 start makes the earliest overnight-booked pickup
 * 07:30; an 06:00 start makes it 06:30.
 *
 * One value for every channel: the Worker applies the saved setting at the start of each
 * request (website quotes, Olivia, WhatsApp), and the website applies it from the public
 * booking settings. Missing or invalid values keep 07:00, so nothing changes until the
 * owner saves a new time.
 */

export const DEFAULT_OWNER_MORNING_START_MINUTES = 7 * 60;
/** Earliest and latest choices on the dashboard, in 15-minute steps. */
export const MIN_OWNER_MORNING_START_MINUTES = 4 * 60;
export const MAX_OWNER_MORNING_START_MINUTES = 11 * 60;
export const OWNER_MORNING_START_STEP_MINUTES = 15;

let current = DEFAULT_OWNER_MORNING_START_MINUTES;

/** Minutes after midnight (UK time) when approvals start again each morning. */
export function ownerMorningStartMinutes(): number {
  return current;
}

/** "HH:MM" (or minutes) → minutes, or null if not an allowed choice. */
export function parseOwnerMorningStart(value: unknown): number | null {
  let minutes: number | null = null;
  if (typeof value === "number" && Number.isInteger(value)) minutes = value;
  else if (typeof value === "string") {
    const m = value.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (m) minutes = Number(m[1]) * 60 + Number(m[2]);
  }
  if (minutes == null) return null;
  if (minutes < MIN_OWNER_MORNING_START_MINUTES || minutes > MAX_OWNER_MORNING_START_MINUTES) return null;
  if (minutes % OWNER_MORNING_START_STEP_MINUTES !== 0) return null;
  return minutes;
}

export function normalizeOwnerMorningStartTime(value: unknown): string {
  return formatOwnerMorningStart(parseOwnerMorningStart(value) ?? DEFAULT_OWNER_MORNING_START_MINUTES);
}

export function formatOwnerMorningStart(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

/** Apply the saved setting (invalid or missing → 07:00). */
export function setOwnerMorningStart(value: unknown): void {
  current = parseOwnerMorningStart(value) ?? DEFAULT_OWNER_MORNING_START_MINUTES;
}

/** Every allowed choice, "04:00" … "11:00". */
export function ownerMorningStartChoices(): string[] {
  const out: string[] = [];
  for (let m = MIN_OWNER_MORNING_START_MINUTES; m <= MAX_OWNER_MORNING_START_MINUTES; m += OWNER_MORNING_START_STEP_MINUTES) {
    out.push(formatOwnerMorningStart(m));
  }
  return out;
}
