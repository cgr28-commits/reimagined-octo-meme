/**
 * Reading the owner's availability safely (owner request, 26 Dec 2026).
 *
 * Two saved records say when he is unavailable: his rules and quick blocks, and his saved periods
 * and notice settings. A failed read used to count as "no blocks", so a customer could pay for a
 * time he had closed. Now a read is tried again, then taken from a second copy, and if neither can
 * be read the caller is told so: it must not treat the owner as available.
 */
import { DEFAULT_BOOKING_EMAIL, trySendResendOnlyEmail, type WorkerEmailEnv } from "./worker-email";

export type AvailabilityRecord = "smart-ops:state" | "booking:settings";

/** The answer a customer gets at the payment step. Nothing has been charged or held. */
export const AVAILABILITY_UNCHECKED_CODE = "availability_unchecked";
export const AVAILABILITY_UNCHECKED_MESSAGE =
  "We couldn’t check availability just now, so no payment has been taken. Please try again in a few minutes.";

export class AvailabilitySettingsUnreadableError extends Error {
  constructor(readonly record: AvailabilityRecord) {
    super(`Availability settings could not be read: ${record}`);
    this.name = "AvailabilitySettingsUnreadableError";
  }
}

const COPY_KEY: Record<AvailabilityRecord, string> = {
  "smart-ops:state": "availability-copy:smart-ops",
  "booking:settings": "availability-copy:booking-settings",
};
/** Waits before the second and third try. */
const RETRY_AFTER_MS = [150, 350];

type Problem = "copy_used" | "unreadable";
/** Problems met since they were last reported (this Worker instance only). */
const problems = new Set<Problem>();

function note(problem: Problem, record: AvailabilityRecord, error: unknown) {
  problems.add(problem);
  console.warn(JSON.stringify({ event: "availability_settings_read", problem, record, error: error instanceof Error ? error.message : error ? String(error) : "missing" }));
}

/**
 * The saved record, or null when none has ever been saved. Throws when it cannot be read and there
 * is no copy to use.
 */
export async function readAvailabilityRecord(store: KVNamespace, record: AvailabilityRecord): Promise<unknown | null> {
  let failure: unknown = null;
  let missing = false;
  for (let attempt = 0; attempt <= RETRY_AFTER_MS.length; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS[attempt - 1]));
    try {
      const saved = await store.get(record, "json");
      if (saved) return saved;
      missing = true;
      break;
    } catch (error) {
      failure = error;
    }
  }
  let copy: unknown;
  try {
    copy = await store.get(COPY_KEY[record], "json");
  } catch (error) {
    note("unreadable", record, failure ?? error);
    throw new AvailabilitySettingsUnreadableError(record);
  }
  if (copy) {
    note("copy_used", record, failure);
    return copy;
  }
  if (missing) return null;
  note("unreadable", record, failure);
  throw new AvailabilitySettingsUnreadableError(record);
}

/**
 * Saves the copy first, then the record. If either fails the save fails and he is told, so the copy
 * is never older than the record.
 */
export async function saveAvailabilityRecord(store: KVNamespace, record: AvailabilityRecord, value: unknown, options: KVNamespacePutOptions): Promise<void> {
  const text = JSON.stringify(value);
  await store.put(COPY_KEY[record], text, options);
  await store.put(record, text, options);
}

/**
 * The records saved before copies existed get one when the owner opens his dashboard, and a record
 * that has gone missing is put back. A copy older than its record is brought up to date (an earlier
 * version of the Worker saved the record alone); a newer one is left, as storage can answer with an
 * old record for a minute after a save. Never fails: the dashboard has to open either way.
 */
export async function keepAvailabilityCopy(store: KVNamespace, record: AvailabilityRecord): Promise<void> {
  try {
    const [saved, copy] = await Promise.all([store.get(record), store.get(COPY_KEY[record])]);
    const savedAt = (text: string) => Date.parse((JSON.parse(text) as { updatedAt?: string }).updatedAt ?? "") || 0;
    if (saved && (!copy || savedAt(saved) > savedAt(copy))) await store.put(COPY_KEY[record], saved);
    else if (!saved && copy) await store.put(record, copy);
  } catch (error) {
    console.warn(JSON.stringify({ event: "availability_copy_check_failed", record, error: error instanceof Error ? error.message : String(error) }));
  }
}

const alerted = new Set<string>();

/** False on an ordinary payment: nothing extra is started for it. */
export const hasAvailabilityProblems = () => problems.size > 0;

/** Tells the owner, at most once an hour for each kind: the email service drops a repeat with the same key. */
export async function reportAvailabilityProblems(env: WorkerEmailEnv, now = new Date()): Promise<void> {
  const met = [...problems];
  problems.clear();
  for (const problem of met) {
    const key = `availability-settings-${problem}:${now.toISOString().slice(0, 13)}`;
    if (alerted.has(key)) continue;
    alerted.add(key);
    const result = await trySendResendOnlyEmail(env, { to: DEFAULT_BOOKING_EMAIL, idempotencyKey: key, ...ALERTS[problem] }).catch((error: unknown) => ({ sent: false, error: String(error) }));
    if (!result.sent) console.warn(JSON.stringify({ event: "availability_alert_failed", problem, error: result.error }));
  }
}

const ALERTS: Record<Problem, { subject: string; body: string }> = {
  unreadable: {
    subject: "Online booking could not check your availability",
    body: `The website could not read your availability settings, so it refused payment for at least one booking.

The customer was asked to try again in a few minutes. No card was charged or held.

If another of these arrives, open Availability on your dashboard and check that it loads.

This alert is sent at most once an hour.`,
  },
  copy_used: {
    subject: "Your availability was read from the second copy",
    body: `The website could not read your main availability settings and used the second copy instead. Your blocks still applied.

Open Availability on your dashboard and check that everything looks right.

This alert is sent at most once an hour.`,
  },
};
