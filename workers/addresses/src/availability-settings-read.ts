/**
 * Reading and saving the owner's availability safely (owner request, 26 Dec 2026; review of #1346, 27 Dec 2026).
 *
 * Two saved records say when he is unavailable: his rules and quick blocks, and his saved periods and notice
 * settings. A failed or empty read used to count as "no blocks", so a customer could pay for a time he had
 * closed. Now a booking is decided only on the record held in availability-authority.ts, and only when that
 * record is known to be the current one. Anything else is "not known", which is never "available".
 */
import { AVAILABILITY_RECORDS, NEVER, type AuthorityConfirm, type AuthoritySave, type AuthoritySnapshot, type MirrorRead } from "./availability-authority";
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
  constructor(reason: "conflict" | "settling" | "unreachable" | "incomplete") {
    super(
      reason === "conflict"
        ? "Not saved: these settings were changed somewhere else. Refresh the page and try again."
        : reason === "settling"
          ? "Not saved: the system is checking your settings after an update. Please try again in two minutes."
          : reason === "incomplete"
            ? "Not confirmed: some settings could not be read. Set them again, tick both boxes, then confirm."
            : "Not saved: your availability settings could not be reached. Please try again in a minute.",
    );
    this.name = "AvailabilityNotSavedError";
    this.status = reason === "conflict" ? 409 : 503;
  }
}

/** For the owner's own pages: his settings could not be read or saved, said plainly. Null: another error. */
export function availabilityErrorForOwner(error: unknown, saving: boolean): { error: string; status: number } | null {
  if (error instanceof AvailabilityNotSavedError) return { error: error.message, status: error.status };
  if (!(error instanceof AvailabilitySettingsUnreadableError)) return null;
  return { error: saving ? new AvailabilityNotSavedError("unreachable").message : "Your availability settings could not be loaded. Please try again in a minute.", status: 503 };
}

/**
 * proven: for deciding a booking. The default, so new code is safe.
 * latest: for the owner's own pages, and before a save. The newest known, confirmed or not.
 * mirror: for wording, timings and background jobs that decide no booking.
 *
 * Until he switches the record on, all three read the ordinary store, as before, except that not being able to tell
 * is refused, not taken as "nothing closed". Once it is on, "proven" throws unless the confirmed record is known,
 * "latest" throws unless the record can be reached, and no booking or save ever goes by the ordinary store again.
 *
 * AVAILABILITY_RECORD: "0" watches only. "1" offers him the switch on his dashboard. "required" is for after he has
 * switched it on: the record is taken as on whatever else is lost. No value turns it off again.
 */
export type AvailabilityReadMode = "proven" | "latest" | "mirror";

/**
 * Once the record is on, the mirror of his saved periods also closes everything for good, for each kind of vehicle.
 * This version takes these three out whenever it reads the mirror. A version from before this change cannot: it
 * sees him as unavailable and takes no payment, so an accidental rollback is safe while it is live. They also
 * show that the record is on.
 */
const CLOSED_TO_EARLIER_VERSIONS = "closed-to-earlier-versions";
const closures = [undefined, "minibus", "executive"].map((resource) => ({
  id: `${CLOSED_TO_EARLIER_VERSIONS}${resource ? `-${resource}` : ""}`,
  startLocal: "2026-01-01T00:00",
  endLocal: "2099-12-31T00:00",
  mode: "no_availability",
  ...(resource ? { resource } : {}),
  note: "Automatic. An earlier version of the website is running: put the current version back. Do not delete this.",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
}));
type Periods = { unavailablePeriods?: unknown };
const isClosure = (p: unknown) => String((p as { id?: unknown } | null)?.id ?? "").startsWith(CLOSED_TO_EARLIER_VERSIONS);
const withoutClosures = (value: unknown): unknown => {
  const periods = (value as Periods | null)?.unavailablePeriods;
  return Array.isArray(periods) && periods.some(isClosure) ? { ...(value as object), unavailablePeriods: periods.filter((p) => !isClosure(p)) } : value;
};
const mirrorText = (record: AvailabilityRecord, value: SavedRecord) =>
  JSON.stringify(record === "booking:settings" ? { ...value, unavailablePeriods: [...(value.unavailablePeriods as unknown[]), ...closures] } : value);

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

/** `ns` is missing only when the Worker was released without its coordinator: then nothing is known, and all is refused. */
type Authority = { ns?: DurableObjectNamespace; offered: boolean; required: boolean };
const authorities = new WeakMap<object, Authority>();
/** Stores whose record is known to be on. It never goes off. */
const active = new WeakSet<object>();
const readOnly = new WeakSet<object>();
type AuthorityEnv = { TRACKING_STORE?: KVNamespace; QUOTE_LEAD_COORDINATOR?: DurableObjectNamespace; AVAILABILITY_RECORD?: string };

/** The website preview's view of the live store: it has its own coordinator, and saves nothing. */
export function neverConnectAvailability(store: KVNamespace): void {
  readOnly.add(store);
}

/** Called wherever the Worker starts work, so every later read or save of this store goes through the one record. */
export function connectAvailabilityAuthority(env: object): void {
  const { TRACKING_STORE, QUOTE_LEAD_COORDINATOR, AVAILABILITY_RECORD } = env as AuthorityEnv;
  // The live configuration always has this setting, so with it a missing coordinator is a fault, never "not connected".
  if (TRACKING_STORE && (QUOTE_LEAD_COORDINATOR || AVAILABILITY_RECORD !== undefined) && !readOnly.has(TRACKING_STORE))
    authorities.set(TRACKING_STORE, { ns: QUOTE_LEAD_COORDINATOR, offered: AVAILABILITY_RECORD === "1" || AVAILABILITY_RECORD === "required", required: AVAILABILITY_RECORD === "required" });
}

/** For a wrapper around a store. */
export function shareAvailabilityAuthority(from: KVNamespace, to: KVNamespace): void {
  const authority = authorities.get(from);
  if (authority) authorities.set(to, authority);
  if (active.has(from)) active.add(to);
}

/** Whether a time that cannot be checked for another reason (his diary) is refused too. Known once his settings were read. */
export const availabilityFailsClosed = (store: KVNamespace): boolean => !authorities.has(store) || active.has(store);

type Action = "snapshot" | "on" | "note" | "save" | "confirm" | "suspend" | "fence" | "arm";
async function call<T>(ns: DurableObjectNamespace, action: Action, body: object = {}): Promise<T> {
  const instance = action === "fence" || action === "arm" ? "availability-fence" : "availability-settings";
  const res = await ns.get(ns.idFromName(instance)).fetch(`https://quote-lead-coordinator/availability-${action}`, { method: "POST", body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`availability record: ${res.status}`);
  return (await res.json()) as T;
}

/** The mirror as it is stored, and whether it shows that the record is on. */
type StoredMirror = { read: MirrorRead; closed: boolean; text: string | null };
async function readMirror(store: KVNamespace, record: AvailabilityRecord): Promise<StoredMirror> {
  let text: string | null;
  try {
    const got: unknown = await tried(() => store.get(record));
    text = got === null || got === undefined ? null : typeof got === "string" ? got : JSON.stringify(got);
  } catch {
    return { read: "unreadable", closed: false, text: null };
  }
  if (text === null) return { read: "missing", closed: false, text };
  try {
    const value: unknown = JSON.parse(text);
    const open = withoutClosures(value);
    return { read: { value: open }, closed: open !== value, text };
  } catch {
    return { read: { value: null }, closed: false, text };
  }
}
type Mirrors = Record<AvailabilityRecord, StoredMirror>;
const readMirrors = async (store: KVNamespace): Promise<Mirrors> => {
  const [rules, settings] = await Promise.all(AVAILABILITY_RECORDS.map((record) => readMirror(store, record)));
  return { "smart-ops:state": rules!, "booking:settings": settings! };
};

/**
 * Both records at one moment, with the fence. If another version may have been live, both are first marked
 * unconfirmed and only then is the fence put up again: stopped half way, the next read starts over.
 */
async function readRecord(store: KVNamespace, authority: Authority, mirrors: Mirrors): Promise<AuthoritySnapshot> {
  const { ns, required } = authority;
  if (!ns) throw new Error("the coordinator is not connected");
  const body = { mirrors: Object.fromEntries(AVAILABILITY_RECORDS.map((record) => [record, mirrors[record].read])) };
  const [first, fence] = await Promise.all([call<AuthoritySnapshot>(ns, "snapshot", body), call<{ intact: boolean; on: boolean }>(ns, "fence")]);
  // Any one of these shows that he switched it on. If the record itself does not, it was lost: nothing is confirmed.
  const on = first.active || fence.on || mirrors["booking:settings"].closed || required || active.has(store);
  let now = first;
  if (!fence.intact) {
    await call(ns, "suspend");
    now = await call<AuthoritySnapshot>(ns, "snapshot", body);
    await call(ns, "arm", { on });
    if (on) console.warn(JSON.stringify({ event: "availability_settings_read", problem: "another_version" }));
  }
  // The record was lost: it is told again that it is on, still with nothing confirmed.
  if (on && !now.active) await call(ns, "on");
  // And the second witness, if it was put up before he switched it on.
  if (on && fence.intact && !fence.on) await call(ns, "arm", { on });
  if (on) active.add(store);
  return { ...now, active: on };
}

/** Null: not switched on, so the ordinary store decides, as before. Throws when it cannot be told. */
async function readIfOn(store: KVNamespace, authority: Authority, mirrors: Mirrors): Promise<AuthoritySnapshot | null> {
  const seen = await tried(() => readRecord(store, authority, mirrors));
  return seen.active ? seen : null;
}

type Problem = "unreadable" | "unconfirmed";
/** Problems met since they were last reported (this Worker instance only). */
const problems = new Set<Problem>();
function note(problem: Problem, record: AvailabilityRecord, detail: string) {
  problems.add(problem);
  console.warn(JSON.stringify({ event: "availability_settings_read", problem, record, detail }));
}

/** What the page shows when nothing is confirmed. A date of "never" makes it the base for setting the record up. */
const unconfirmed = (value: unknown) => (value && typeof value === "object" ? { ...value, updatedAt: NEVER } : null);

/** The saved record, or null when none has been saved (never once the record is on, for a booking: that throws). */
export async function readAvailabilityRecord(store: KVNamespace, record: AvailabilityRecord, mode: AvailabilityReadMode = "proven"): Promise<unknown | null> {
  const authority = authorities.get(store);
  // Not connected: a script or the website preview. Every entry to the live Worker connects (checked by a test).
  if (!authority) {
    try {
      return withoutClosures(await tried(() => store.get(record, "json"))) || null;
    } catch (error) {
      note("unreadable", record, String(error));
      throw new AvailabilitySettingsUnreadableError(record);
    }
  }
  const mirrors = await readMirrors(store);
  const mirror = mirrors[record].read;
  const mirrored = typeof mirror === "object" ? mirror.value : null;
  if (mode === "mirror" && isUsableAvailabilityRecord(record, mirrored)) return mirrored;
  let on: AuthoritySnapshot | null;
  try {
    on = await readIfOn(store, authority, mirrors);
    // As before the record existed, except that a store that cannot be read is not "nothing saved".
    if (!on && mirror === "unreadable") throw new Error("the store cannot be read");
  } catch (error) {
    note("unreadable", record, String(error));
    throw new AvailabilitySettingsUnreadableError(record);
  }
  if (!on) return mirrored || null;
  const answer = on.records[record];
  if (answer.confirmed && answer.value) return answer.value;
  note("unconfirmed", record, answer.value ? "newest known" : typeof mirror === "string" ? mirror : "damaged");
  if (mode === "proven") throw new AvailabilitySettingsUnreadableError(record);
  return answer.value ?? unconfirmed(mirrored);
}

/**
 * Saves the record and returns it as saved. Once it is on: unless it changed since `base` (its updatedAt when this
 * change read it), and the mirror follows. The mirror decides nothing, so one that cannot be written is put right
 * by the next check.
 */
export async function saveAvailabilityRecord<T extends { updatedAt: string }>(store: KVNamespace, record: AvailabilityRecord, base: string, value: T, options: KVNamespacePutOptions): Promise<T> {
  const authority = authorities.get(store);
  const plain = async () => {
    await store.put(record, JSON.stringify(value), options);
    return value;
  };
  if (!authority) return plain();
  const { ns } = authority;
  if (!ns) throw new AvailabilityNotSavedError("unreachable");
  let answer: AuthoritySave;
  try {
    // The save itself is not repeated: if the answer was lost the save may have been made, and he is asked to look again.
    if (!active.has(store) && !(await readIfOn(store, authority, await readMirrors(store)))) {
      const id = crypto.randomUUID();
      if (!(await call<{ active: boolean }>(ns, "note", { record, id })).active)
        try {
          return await plain();
        } finally {
          // If this does not arrive, he can switch the record on a quarter of an hour later.
          await call(ns, "note", { record, id, finished: true }).catch(() => undefined);
        }
    }
    answer = await call<AuthoritySave>(ns, "save", { record, base, value });
  } catch (error) {
    console.warn(JSON.stringify({ event: "availability_save_failed", record, error: String(error) }));
    throw new AvailabilityNotSavedError("unreachable");
  }
  if (answer.state !== "saved") throw new AvailabilityNotSavedError(answer.state === "inactive" ? "settling" : answer.state);
  await keepAvailabilityMirror(store, options);
  return answer.value as unknown as T;
}

/**
 * Once the record is on: brings the mirror up to it, and lets it notice a change made by an older version. Checked
 * again after writing, so a save made meanwhile is never left with an older mirror. Never fails.
 */
export async function keepAvailabilityMirror(store: KVNamespace, options?: KVNamespacePutOptions): Promise<void> {
  const authority = authorities.get(store);
  if (!authority) return;
  try {
    const written: Partial<Record<AvailabilityRecord, string>> = {};
    for (let round = 0; round < 3; round += 1) {
      const mirrors = await readMirrors(store);
      const on = await readIfOn(store, authority, mirrors);
      if (!on) return;
      let wrote = false;
      for (const record of AVAILABILITY_RECORDS) {
        const answer = on.records[record];
        if (!answer.confirmed) note("unconfirmed", record, "check");
        // Just after another version was live, its last save may not have appeared yet: the mirror is left alone.
        if (!answer.value || (answer.readyAt !== undefined && Date.now() < answer.readyAt)) continue;
        const text = mirrorText(record, answer.value);
        if (text === written[record] || text === mirrors[record].text) continue;
        await tried(() => store.put(record, text, options ?? { expirationTtl: 60 * 60 * 24 * 365 * 5 }));
        written[record] = text;
        wrote = true;
      }
      if (!wrote) return;
    }
  } catch (error) {
    console.warn(JSON.stringify({ event: "availability_mirror_failed", error: error instanceof Error ? error.message : String(error) }));
  }
}

/** What he confirms: written from one answer of the record, so the list and the token are of the same moment. */
export type AvailabilityReview = {
  /** offer: he may switch the record on; bookings carry on as before. paused: no online payment until he confirms. */
  phase: "offer" | "paused";
  /** He can confirm from this moment. */
  readyAt: string;
  token: string;
  blocks: string[];
  settings: Array<[string, string]>;
  /** Blocks and periods that were there when he last confirmed and are not now. */
  missing: string[];
  /** Some of it could not be read: he has to set it again and say so. */
  incomplete: boolean;
};
type Described = Pick<AvailabilityReview, "blocks" | "settings" | "missing">;
type Shown = Record<AvailabilityRecord, unknown>;

async function review(store: KVNamespace, describe: (now: Shown, before: Partial<Shown>) => Described): Promise<{ review: AvailabilityReview; revision: string; rebuilt: Partial<Shown>; ns: DurableObjectNamespace } | null> {
  const authority = authorities.get(store);
  if (!authority) return null;
  const mirrors = await readMirrors(store);
  const seen = await tried(() => readRecord(store, authority, mirrors));
  if (!seen.active && !authority.offered) return null;
  if (seen.active && AVAILABILITY_RECORDS.every((record) => seen.records[record].confirmed)) return null;
  const now = {} as Shown;
  const rebuilt: Partial<Shown> = {};
  const before: Partial<Shown> = {};
  for (const record of AVAILABILITY_RECORDS) {
    const answer = seen.records[record];
    const read = mirrors[record].read;
    now[record] = answer.value ?? unconfirmed(typeof read === "object" ? read.value : null);
    if (!answer.value) rebuilt[record] = now[record] ?? {};
    if (answer.before) before[record] = answer.before;
  }
  const described = describe(now, before);
  const incomplete = Object.keys(rebuilt).length > 0;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([seen.active, seen.revision, now, described])));
  return {
    review: {
      phase: seen.active ? "paused" : "offer",
      readyAt: new Date(Math.max(...AVAILABILITY_RECORDS.map((record) => seen.records[record].readyAt ?? 0))).toISOString(),
      token: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join(""),
      incomplete,
      ...described,
    },
    revision: seen.revision,
    rebuilt,
    ns: authority.ns!, // readRecord throws without it
  };
}

/** For the owner's dashboard. Null: nothing to confirm. */
export const readAvailabilityReview = async (store: KVNamespace, describe: (now: Shown, before: Partial<Shown>) => Described) => (await review(store, describe))?.review ?? null;

/**
 * He has checked the list with this token. `complete` fills in a record that could not be read, from what he was
 * shown; it is only used if he said that he has set it again.
 */
export async function confirmAvailability(
  store: KVNamespace,
  input: { token: unknown; setAgain: unknown },
  describe: (now: Shown, before: Partial<Shown>) => Described,
  complete: (record: AvailabilityRecord, shown: unknown) => unknown,
): Promise<void> {
  let answer: AuthorityConfirm;
  try {
    const seen = await review(store, describe);
    if (!seen || input.token !== seen.review.token) throw new AvailabilityNotSavedError("conflict");
    if (seen.review.incomplete && input.setAgain !== true) throw new AvailabilityNotSavedError("incomplete");
    if (Date.now() < Date.parse(seen.review.readyAt)) throw new AvailabilityNotSavedError("settling");
    const rebuilt = Object.fromEntries(Object.entries(seen.rebuilt).map(([record, shown]) => [record, complete(record as AvailabilityRecord, shown)]));
    // One step, in one place. Nothing is written to the ordinary store before it, so there is nothing to undo.
    answer = await call<AuthorityConfirm>(seen.ns, "confirm", { revision: seen.revision, rebuilt });
  } catch (error) {
    if (error instanceof AvailabilityNotSavedError) throw error;
    // If only the answer was lost it is confirmed all the same: the page then shows nothing more to confirm.
    console.warn(JSON.stringify({ event: "availability_confirm_failed", error: String(error) }));
    throw new AvailabilityNotSavedError("unreachable");
  }
  if (answer.state !== "confirmed") throw new AvailabilityNotSavedError(answer.state === "changed" ? "conflict" : answer.state);
  active.add(store);
  console.log(JSON.stringify({ event: "availability_confirmed" }));
  // The closures for earlier versions go in with the mirror. If they cannot be written now, the five-minute job does it.
  await keepAvailabilityMirror(store);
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
    subject: "Online payment is paused: please confirm your availability",
    body: `Online payment is paused, because the website is not certain that it has your latest availability settings.

Open Availability on your dashboard, check that your blocks and unavailable periods are right, and press "These are right". Customers cannot pay online until you do.

This alert is sent at most once an hour until you confirm.`,
  },
};
