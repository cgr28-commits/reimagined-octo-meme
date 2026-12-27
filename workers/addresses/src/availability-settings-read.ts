/**
 * Reading and saving the owner's availability safely (owner request, 26 Dec 2026; review of #1346, 27 Dec 2026).
 *
 * Two saved records say when he is unavailable: his rules and quick blocks, and his saved periods and notice
 * settings. A failed or empty read used to count as "no blocks", so a customer could pay for a time he had
 * closed. Now a booking is decided only on the record held in availability-authority.ts, and only when that
 * record is known to be the current one. Anything else is "not known", which is never "available".
 */
import type { AuthorityRead, AuthoritySave, MirrorRead } from "./availability-authority";
import { isUsableAvailabilityRecord, type AvailabilityRecord, type SavedRecord } from "./availability-record-shape";
import { DEFAULT_BOOKING_EMAIL, trySendResendOnlyEmail, type WorkerEmailEnv } from "./worker-email";

export type { AvailabilityRecord } from "./availability-record-shape";

/** The answer a customer gets at the payment step. Nothing has been charged or held. */
export const AVAILABILITY_UNCHECKED_CODE = "availability_unchecked";
export const AVAILABILITY_UNCHECKED_MESSAGE =
  "We couldn’t check availability just now, so no payment has been taken. Please try again in a few minutes.";

/** His availability is not known: his settings, or his diary. Never to be treated as available. */
export class AvailabilitySettingsUnreadableError extends Error {
  constructor(readonly record: AvailabilityRecord | "diary") {
    super(`Availability could not be checked: ${record}`);
    this.name = "AvailabilitySettingsUnreadableError";
  }
}

/** A save that was not made. The message is for the owner. */
export class AvailabilityNotSavedError extends Error {
  readonly status: 409 | 503;
  constructor(reason: "conflict" | "settling" | "unreachable") {
    super(
      reason === "conflict"
        ? "Not saved: these settings were changed somewhere else. Refresh the page and try again."
        : reason === "settling"
          ? "Not saved: the system is checking your settings after an update. Please try again in two minutes."
          : "Not saved: your availability settings could not be reached. Please try again in a minute.",
    );
    this.name = "AvailabilityNotSavedError";
    this.status = reason === "conflict" ? 409 : 503;
  }
}

/**
 * proven: for deciding a booking. Throws unless the current record is known. The default, so new code is safe.
 * latest: for the owner's own pages, and before a save. The newest known, even while it is being confirmed.
 * mirror: for wording, timings and background jobs that decide no booking. The ordinary store, as before.
 */
export type AvailabilityReadMode = "proven" | "latest" | "mirror";

/** Waits before the second and third try. */
const RETRY_AFTER_MS = [150, 350];
async function tried<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= RETRY_AFTER_MS.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS[attempt]));
    }
  }
}

const authorities = new WeakMap<object, DurableObjectNamespace>();
const readOnly = new WeakSet<object>();
type AuthorityEnv = { TRACKING_STORE?: KVNamespace; QUOTE_LEAD_COORDINATOR?: DurableObjectNamespace };

/** The website preview's view of the live store: it has its own coordinator, and saves nothing. */
export function neverConnectAvailability(store: KVNamespace): void {
  readOnly.add(store);
}

/** Called wherever the Worker starts work, so every later read or save of this store goes through the one record. */
export function connectAvailabilityAuthority(env: object): void {
  const { TRACKING_STORE, QUOTE_LEAD_COORDINATOR } = env as AuthorityEnv;
  if (TRACKING_STORE && QUOTE_LEAD_COORDINATOR && !readOnly.has(TRACKING_STORE)) authorities.set(TRACKING_STORE, QUOTE_LEAD_COORDINATOR);
}

/** For a wrapper around a store. */
export function shareAvailabilityAuthority(from: KVNamespace, to: KVNamespace): void {
  const ns = authorities.get(from);
  if (ns) authorities.set(to, ns);
}

async function call<T>(ns: DurableObjectNamespace, action: "availability-read" | "availability-save", body: object): Promise<T> {
  const res = await ns.get(ns.idFromName("availability-settings")).fetch(`https://quote-lead-coordinator/${action}`, { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`availability record: ${res.status}`);
  return (await res.json()) as T;
}

type Problem = "unreadable" | "needs_saving";
/** Problems met since they were last reported (this Worker instance only). */
const problems = new Set<Problem>();
function note(problem: Problem, record: AvailabilityRecord, detail: string) {
  problems.add(problem);
  console.warn(JSON.stringify({ event: "availability_settings_read", problem, record, detail }));
}

async function readMirror(store: KVNamespace, record: AvailabilityRecord): Promise<MirrorRead> {
  let text: string | null;
  try {
    text = await store.get(record);
  } catch {
    return "unreadable";
  }
  if (text === null) return "missing";
  try {
    return { value: typeof text === "string" ? JSON.parse(text) : text };
  } catch {
    return { value: null };
  }
}

/** What the page shows when nothing is confirmed. A date of "never" makes it the base for setting the record up. */
const unconfirmed = (value: unknown) => (value && typeof value === "object" ? { ...value, updatedAt: new Date(0).toISOString() } : null);

/** The saved record, or null when none is known (never with "proven" in the live system: that throws). */
export async function readAvailabilityRecord(store: KVNamespace, record: AvailabilityRecord, mode: AvailabilityReadMode = "proven"): Promise<unknown | null> {
  const ns = authorities.get(store);
  // Not connected: a script or the website preview. Every entry to the live Worker connects (checked by a test).
  if (!ns) {
    try {
      return (await tried(() => store.get(record, "json"))) || null;
    } catch (error) {
      note("unreadable", record, String(error));
      throw new AvailabilitySettingsUnreadableError(record);
    }
  }
  const mirror = await readMirror(store, record);
  const mirrored = typeof mirror === "object" ? mirror.value : null;
  if (mode === "mirror" && isUsableAvailabilityRecord(record, mirrored)) return mirrored;
  let answer: AuthorityRead;
  try {
    answer = await tried(() => call<AuthorityRead>(ns, "availability-read", { record, mirror }));
  } catch (error) {
    if (mode !== "proven" && mirrored) return mirrored;
    note("unreadable", record, String(error));
    throw new AvailabilitySettingsUnreadableError(record);
  }
  if (answer.state === "current") return answer.value;
  if (mode !== "proven") return answer.state === "settling" ? answer.value : unconfirmed(mirrored);
  if (answer.state === "settling") console.warn(JSON.stringify({ event: "availability_settings_read", problem: "settling", record }));
  else note("needs_saving", record, typeof mirror === "string" ? mirror : "damaged");
  throw new AvailabilitySettingsUnreadableError(record);
}

/**
 * Saves the record, unless it changed since `base` (its updatedAt when he loaded it), and returns it as saved.
 * The mirror follows. It decides nothing, so a mirror that cannot be written is put right by the next check.
 */
export async function saveAvailabilityRecord<T extends { updatedAt: string }>(store: KVNamespace, record: AvailabilityRecord, base: string, value: T, options: KVNamespacePutOptions): Promise<T> {
  const ns = authorities.get(store);
  if (!ns) {
    await store.put(record, JSON.stringify(value), options);
    return value;
  }
  let answer: AuthoritySave;
  try {
    // Not repeated: if the answer was lost the save may have been made, and he is asked to look again.
    answer = await call<AuthoritySave>(ns, "availability-save", { record, base, value });
  } catch (error) {
    console.warn(JSON.stringify({ event: "availability_save_failed", record, error: String(error) }));
    throw new AvailabilityNotSavedError("unreachable");
  }
  if (answer.state !== "saved") throw new AvailabilityNotSavedError(answer.state);
  await keepAvailabilityMirror(store, record, options);
  return answer.value as unknown as T;
}

/**
 * Brings the mirror up to the record, and lets the record notice a change made by an older version. Checked
 * again after writing: a save made meanwhile is never left with an older mirror. Never fails.
 */
export async function keepAvailabilityMirror(store: KVNamespace, record: AvailabilityRecord, options?: KVNamespacePutOptions): Promise<void> {
  const ns = authorities.get(store);
  if (!ns) return;
  try {
    let written = "";
    for (let round = 0; round < 3; round += 1) {
      const mirror = await readMirror(store, record);
      const answer = await call<AuthorityRead>(ns, "availability-read", { record, mirror });
      if (answer.state === "absent") return note("needs_saving", record, typeof mirror === "string" ? mirror : "damaged");
      // While settling, an older version may still be saving: its record is left alone.
      if (answer.state !== "current") return;
      const text = JSON.stringify(answer.value);
      if (text === written || (typeof mirror === "object" && JSON.stringify(mirror.value) === text)) return;
      await store.put(record, text, options ?? { expirationTtl: 60 * 60 * 24 * 365 * 5 });
      written = text;
    }
  } catch (error) {
    console.warn(JSON.stringify({ event: "availability_mirror_failed", record, error: error instanceof Error ? error.message : String(error) }));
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
    body: `The website could not read your availability settings, so it did not take payment for at least one time it could not check.

Customers are asked to try again in a few minutes. No card is charged or held.

If another of these arrives, open Availability on your dashboard and check that it loads.

This alert is sent at most once an hour.`,
  },
  needs_saving: {
    subject: "Online payment is paused: please check your availability",
    body: `Your saved availability settings are missing or damaged, so the website is not taking online payments.

Open Availability on your dashboard, check your blocks and unavailable periods, put back any that are missing, and save your booking notice hours again.

This alert is sent at most once an hour until it is put right.`,
  },
};
