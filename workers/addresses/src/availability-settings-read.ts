/**
 * Reading and saving the owner's availability safely (owner request, 26 Dec 2026; review of #1346, 27 Dec 2026).
 *
 * Two saved records say when he is unavailable: his rules and quick blocks, and his saved periods and notice
 * settings. A failed or empty read used to count as "no blocks", so a customer could pay for a time he had
 * closed. Now a booking is decided only on the record held in availability-authority.ts, and only when that
 * record is known to be the current one. Anything else is "not known", which is never "available".
 */
import { AVAILABILITY_RECORDS, NEVER, type AuthorityConfirm, type AuthorityRead, type AuthoritySave, type MirrorRead } from "./availability-authority";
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
 * proven: for deciding a booking. Throws unless the confirmed record is known. The default, so new code is safe.
 * latest: for the owner's own pages, and before a save. The newest known, confirmed or not.
 * mirror: for wording, timings and background jobs that decide no booking. The ordinary store, as before.
 *
 * AVAILABILITY_FAIL_CLOSED = "0" is the first stage of the release, and the way back: every save and every read
 * still goes through the record, so no block is ever lost, but a booking goes by the newest settings known
 * instead of being refused. Anything else means refuse.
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

type Authority = { ns: DurableObjectNamespace; failClosed: boolean };
const authorities = new WeakMap<object, Authority>();
const readOnly = new WeakSet<object>();
type AuthorityEnv = { TRACKING_STORE?: KVNamespace; QUOTE_LEAD_COORDINATOR?: DurableObjectNamespace; AVAILABILITY_FAIL_CLOSED?: string };

/** The website preview's view of the live store: it has its own coordinator, and saves nothing. */
export function neverConnectAvailability(store: KVNamespace): void {
  readOnly.add(store);
}

/** Called wherever the Worker starts work, so every later read or save of this store goes through the one record. */
export function connectAvailabilityAuthority(env: object): void {
  const { TRACKING_STORE, QUOTE_LEAD_COORDINATOR, AVAILABILITY_FAIL_CLOSED } = env as AuthorityEnv;
  if (TRACKING_STORE && QUOTE_LEAD_COORDINATOR && !readOnly.has(TRACKING_STORE))
    authorities.set(TRACKING_STORE, { ns: QUOTE_LEAD_COORDINATOR, failClosed: AVAILABILITY_FAIL_CLOSED !== "0" });
}

/** For a wrapper around a store. */
export function shareAvailabilityAuthority(from: KVNamespace, to: KVNamespace): void {
  const authority = authorities.get(from);
  if (authority) authorities.set(to, authority);
}

/** Whether a time that cannot be checked (his diary, for example) is refused. */
export const availabilityFailsClosed = (store: KVNamespace): boolean => authorities.get(store)?.failClosed !== false;

type Action = "read" | "save" | "confirm" | "suspend" | "fence" | "arm";
async function call<T>(ns: DurableObjectNamespace, action: Action, body: object = {}): Promise<T> {
  const instance = action === "fence" || action === "arm" ? "availability-fence" : "availability-settings";
  const res = await ns.get(ns.idFromName(instance)).fetch(`https://quote-lead-coordinator/availability-${action}`, { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`availability record: ${res.status}`);
  return (await res.json()) as T;
}

/**
 * The record, with the fence. If another version may have been live, both records are first marked unconfirmed and
 * only then is the fence put up again: stopped half way, the next read starts over.
 */
async function readAuthority(ns: DurableObjectNamespace, record: AvailabilityRecord, mirror: MirrorRead): Promise<AuthorityRead> {
  const [answer, fence] = await Promise.all([
    call<AuthorityRead>(ns, "read", { record, mirror }),
    call<{ intact: boolean }>(ns, "fence"),
  ]);
  if (fence.intact) return answer;
  await call(ns, "suspend");
  const suspended = await call<AuthorityRead>(ns, "read", { record, mirror });
  await call(ns, "arm");
  console.warn(JSON.stringify({ event: "availability_settings_read", problem: "another_version", record }));
  return suspended;
}

type Problem = "unreadable" | "unconfirmed";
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
const unconfirmed = (value: unknown) => (value && typeof value === "object" ? { ...value, updatedAt: NEVER } : null);

/** The saved record, or null when none is known (never with "proven" in the live system: that throws). */
export async function readAvailabilityRecord(store: KVNamespace, record: AvailabilityRecord, mode: AvailabilityReadMode = "proven"): Promise<unknown | null> {
  const authority = authorities.get(store);
  // Not connected: a script or the website preview. Every entry to the live Worker connects (checked by a test).
  if (!authority) {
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
    answer = await tried(() => readAuthority(authority.ns, record, mirror));
  } catch (error) {
    if ((mode !== "proven" || !authority.failClosed) && mirrored) return mirrored;
    note("unreadable", record, String(error));
    throw new AvailabilitySettingsUnreadableError(record);
  }
  if (answer.confirmed && answer.value) return answer.value;
  note("unconfirmed", record, answer.value ? "newest known" : typeof mirror === "string" ? mirror : "damaged");
  if (mode === "proven" && authority.failClosed) throw new AvailabilitySettingsUnreadableError(record);
  return answer.value ?? unconfirmed(mirrored);
}

/**
 * Saves the record, unless it changed since `base` (its updatedAt when he loaded it), and returns it as saved.
 * The mirror follows. It decides nothing, so a mirror that cannot be written is put right by the next check.
 */
export async function saveAvailabilityRecord<T extends { updatedAt: string }>(store: KVNamespace, record: AvailabilityRecord, base: string, value: T, options: KVNamespacePutOptions): Promise<T> {
  const ns = authorities.get(store)?.ns;
  if (!ns) {
    await store.put(record, JSON.stringify(value), options);
    return value;
  }
  let answer: AuthoritySave;
  try {
    // Not repeated: if the answer was lost the save may have been made, and he is asked to look again.
    answer = await call<AuthoritySave>(ns, "save", { record, base, value });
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
  const ns = authorities.get(store)?.ns;
  if (!ns) return;
  try {
    let written = "";
    for (let round = 0; round < 3; round += 1) {
      const mirror = await readMirror(store, record);
      const answer = await readAuthority(ns, record, mirror);
      if (!answer.confirmed) note("unconfirmed", record, "check");
      // Just after another version was live, its last save may not have appeared yet: the mirror is left alone.
      if (!answer.value || (answer.readyAt !== undefined && Date.now() < answer.readyAt)) return;
      const text = JSON.stringify(answer.value);
      if (text === written || (typeof mirror === "object" && JSON.stringify(mirror.value) === text)) return;
      await tried(() => store.put(record, text, options ?? { expirationTtl: 60 * 60 * 24 * 365 * 5 }));
      written = text;
    }
  } catch (error) {
    console.warn(JSON.stringify({ event: "availability_mirror_failed", record, error: error instanceof Error ? error.message : String(error) }));
  }
}

/** For the owner's dashboard: null when both records are confirmed. */
export type AvailabilityConfirmation = {
  /** Online payment waits for this (false: bookings go by the newest settings known). */
  paymentPaused: boolean;
  /** He can confirm from this moment. */
  readyAt: string;
  /** The records as shown to him, and whether each could be read in full. */
  records: Record<AvailabilityRecord, { updatedAt: string; complete: boolean }>;
  /** Blocks and periods that were there when he last confirmed and are not now. */
  missing: string[];
};

export async function readAvailabilityConfirmation(store: KVNamespace, describeMissing: (record: AvailabilityRecord, before: SavedRecord, now: SavedRecord | undefined) => string[]): Promise<AvailabilityConfirmation | null> {
  const authority = authorities.get(store);
  if (!authority) return null;
  const answers = await Promise.all(
    AVAILABILITY_RECORDS.map(async (record) => [record, await tried(async () => readAuthority(authority.ns, record, await readMirror(store, record)))] as const),
  );
  if (answers.every(([, a]) => a.confirmed)) return null;
  return {
    paymentPaused: authority.failClosed,
    readyAt: new Date(Math.max(...answers.map(([, a]) => a.readyAt ?? 0))).toISOString(),
    records: Object.fromEntries(answers.map(([record, a]) => [record, { updatedAt: a.value?.updatedAt ?? NEVER, complete: Boolean(a.value) }])) as AvailabilityConfirmation["records"],
    missing: answers.flatMap(([record, a]) => (a.before ? describeMissing(record, a.before, a.value) : [])),
  };
}

/** He has checked what the dashboard shows. `values`: what it showed for a record that could not be read in full. */
export async function confirmAvailability(store: KVNamespace, shown: unknown, values: Record<AvailabilityRecord, unknown>): Promise<void> {
  const ns = authorities.get(store)?.ns;
  let answer: AuthorityConfirm;
  try {
    if (!ns) throw new Error("not connected");
    // Looked at once more first, so anything newer that has appeared since is found.
    for (const record of AVAILABILITY_RECORDS) {
      const mirror = await readMirror(store, record);
      if (mirror === "unreadable") throw new Error("mirror unreadable");
      await readAuthority(ns, record, mirror);
    }
    answer = await call<AuthorityConfirm>(ns, "confirm", { shown: shown && typeof shown === "object" ? shown : {}, values });
  } catch (error) {
    console.warn(JSON.stringify({ event: "availability_confirm_failed", error: String(error) }));
    throw new AvailabilityNotSavedError("unreachable");
  }
  if (answer.state !== "confirmed") throw new AvailabilityNotSavedError(answer.state === "changed" ? "conflict" : "settling");
  console.log(JSON.stringify({ event: "availability_confirmed" }));
  await Promise.all(AVAILABILITY_RECORDS.map((record) => keepAvailabilityMirror(store, record)));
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
  unconfirmed: {
    subject: "Please confirm your availability",
    body: `Your availability settings need checking after an update to the website.

Open Availability on your dashboard, check that your blocks and unavailable periods are right, and press "These are right". If online payment is paused until then, that page says so.

This alert is sent at most once an hour until you confirm.`,
  },
};
