/**
 * The one record that decides whether the owner is available (Dot's reviews of #1346, 27 Dec 2026).
 *
 * The ordinary store (KV) can answer with an old value for about a minute after a save, or with nothing, and
 * two copies in it cannot prove each other. So his rules and saved periods are held here, inside the existing
 * QuoteLeadCoordinator: strongly consistent, one request at a time.
 *
 * Not switched on: KV decides, exactly as before this file existed. The record only watches, so that he can be
 * shown what it would hold. Switched on: by the owner, on his dashboard, when he confirms what he is shown. From
 * then on the record decides, KV is only a mirror, and there is no way back to KV: nothing falls back to it.
 *
 * Confirmed: every change since he confirmed was made here. The record is unconfirmed if it is ever lost, if the
 * mirror holds something newer, or if another version of the Worker may have been live. Time alone never confirms.
 *
 * The fence notices another version. A second instance holds a marker and ticks by an alarm every FENCE_TICK_MS.
 * Alarms run the code that is live, and in every version before this one the alarm wipes the instance: after a
 * rollback the marker is gone. It proves nothing about versions live for less than one tick, so it is not the only
 * protection: the mirror also carries closures that earlier versions obey (availability-settings-read.ts).
 */
import { isUsableAvailabilityRecord, type AvailabilityRecord, type SavedRecord } from "./availability-record-shape";

/** Longer than KV can keep answering with an old value (about 60 seconds). Nothing is saved or confirmed sooner. */
export const SETTLE_MS = 2 * 60_000;
export const FENCE_TICK_MS = 30_000;
/** A marker this old proves nothing either: neither the alarm nor two five-minute jobs ran. */
export const FENCE_STALE_MS = 11 * 60_000;
export const NEVER = new Date(0).toISOString();
export const AVAILABILITY_RECORDS = ["smart-ops:state", "booking:settings"] as const satisfies readonly AvailabilityRecord[];

/** What the caller saw in the mirror: a value, or why there is none. */
export type MirrorRead = { value: unknown } | "missing" | "unreadable";
/** No value: nothing usable is known here or in the mirror. `before`: what was confirmed until then. */
export type AuthorityRead = { confirmed: boolean; value?: SavedRecord; before?: SavedRecord; readyAt?: number };
/** Both records at one moment. `revision` changes with anything he would be confirming. */
export type AuthoritySnapshot = { active: boolean; revision: string; records: Record<AvailabilityRecord, AuthorityRead> };
export type AuthoritySave = { state: "saved"; value: SavedRecord } | { state: "conflict" | "settling" | "inactive" };
export type AuthorityConfirm = { state: "confirmed" | "changed" | "settling" | "incomplete" };

type Held = { value?: SavedRecord; before?: SavedRecord; unconfirmedSince?: number };
const key = (record: AvailabilityRecord) => `availability:${record}`;
const ACTIVE = "availability:active";
const at = (value: SavedRecord) => Date.parse(value.updatedAt);
const answer = (held: Held): AuthorityRead =>
  held.unconfirmedSince === undefined
    ? { confirmed: true, value: held.value }
    : { confirmed: false, value: held.value, before: held.before, readyAt: held.unconfirmedSince + SETTLE_MS };
const isActive = async (storage: DurableObjectStorage) => (await storage.get<boolean>(ACTIVE)) === true;

async function look(storage: DurableObjectStorage, record: AvailabilityRecord, mirror: MirrorRead, now: number): Promise<Held> {
  const held = await storage.get<Held>(key(record));
  const mirrored = typeof mirror === "object" && isUsableAvailabilityRecord(record, mirror.value) ? mirror.value : undefined;
  if (held && !(mirrored && (!held.value || at(mirrored) > at(held.value)))) return held;
  // First look, or saved somewhere that does not know this record.
  const next: Held = { value: mirrored, before: held?.before ?? held?.value, unconfirmedSince: now };
  await storage.put(key(record), next);
  return next;
}

async function snapshot(storage: DurableObjectStorage, mirrors: Record<string, MirrorRead>, now: number): Promise<AuthoritySnapshot> {
  const held: Held[] = [];
  for (const record of AVAILABILITY_RECORDS) held.push(await look(storage, record, mirrors[record] ?? "unreadable", now));
  return {
    active: await isActive(storage),
    revision: held.map((h) => `${h.value?.updatedAt ?? "none"}/${h.unconfirmedSince ?? "confirmed"}`).join("|"),
    records: Object.fromEntries(AVAILABILITY_RECORDS.map((record, i) => [record, answer(held[i]!)])) as AuthoritySnapshot["records"],
  };
}

/** Longer than a request that stopped half way can still be writing. */
export const PENDING_MS = 15 * 60_000;
const PENDING = "availability:pending";
type Pending = Record<string, number>;
const stillPending = async (storage: DurableObjectStorage, now: number): Promise<Pending> =>
  Object.fromEntries(Object.entries((await storage.get<Pending>(PENDING)) ?? {}).filter(([, since]) => now - since < PENDING_MS));

/**
 * Not switched on yet: a save is about to be made in KV (`note`), or has been made or has failed (`noted`). Between the
 * two the record cannot be switched on, so a slow save never lands in KV after KV has stopped deciding. If it is on
 * already, the save is not to be made in KV at all.
 */
async function note(storage: DurableObjectStorage, record: AvailabilityRecord, id: string, finished: boolean, now: number): Promise<{ active: boolean }> {
  const pending = await stillPending(storage, now);
  if (finished) delete pending[id];
  else if (await isActive(storage)) return { active: true };
  else pending[id] = now;
  await storage.put(PENDING, pending);
  if (await isActive(storage)) return { active: true };
  await storage.put(key(record), { ...(await storage.get<Held>(key(record))), unconfirmedSince: now });
  return { active: false };
}

async function save(storage: DurableObjectStorage, record: AvailabilityRecord, base: string, value: SavedRecord, now: number): Promise<AuthoritySave> {
  if (!(await isActive(storage))) return { state: "inactive" };
  const held = await storage.get<Held>(key(record));
  // A newer change made elsewhere may not have appeared yet: saving now could undo it.
  if (!held || (held.unconfirmedSince !== undefined && now < held.unconfirmedSince + SETTLE_MS)) return { state: "settling" };
  // `base` is the record this change was made to. If it has changed since, saving would undo the other change.
  if (base !== (held.value?.updatedAt ?? NEVER)) return { state: "conflict" };
  const saved = { ...value, updatedAt: new Date(Math.max(now, held.value ? at(held.value) + 1 : 0)).toISOString() };
  await storage.put(key(record), { ...held, value: saved });
  return { state: "saved", value: saved };
}

/**
 * The owner has checked both records as they were at `revision`. A record that was lost or damaged is only taken as
 * he set it up again (`rebuilt`): never as defaults he was not asked about.
 */
async function confirm(storage: DurableObjectStorage, revision: string, rebuilt: Record<string, unknown>, now: number): Promise<AuthorityConfirm> {
  const seen = await snapshot(storage, {}, now);
  if (revision !== seen.revision) return { state: "changed" };
  if (!seen.active && Object.keys(await stillPending(storage, now)).length) return { state: "settling" };
  const next: Record<string, Held> = {};
  for (const record of AVAILABILITY_RECORDS) {
    const held = seen.records[record];
    if (held.readyAt !== undefined && now < held.readyAt) return { state: "settling" };
    const value = held.value ?? (rebuilt[record] ? { ...(rebuilt[record] as object), updatedAt: new Date(now).toISOString() } : undefined);
    if (!isUsableAvailabilityRecord(record, value)) return { state: "incomplete" };
    next[key(record)] = { value };
  }
  for (const [name, held] of Object.entries(next)) await storage.put(name, held);
  await storage.put(ACTIVE, true);
  return { state: "confirmed" };
}

async function suspend(storage: DurableObjectStorage, now: number): Promise<void> {
  for (const record of AVAILABILITY_RECORDS) {
    const held = await storage.get<Held>(key(record));
    if (held) await storage.put(key(record), { ...held, before: held.before ?? held.value, unconfirmedSince: now });
  }
}

/** `on`: this instance remembers too that the record was switched on, in case the other one is lost. */
type Fence = { tickAt: number; on?: boolean };
const arm = async (storage: DurableObjectStorage, now: number, on: boolean) => {
  await storage.put("availability:fence", { tickAt: now, on } satisfies Fence);
  await storage.setAlarm(now + FENCE_TICK_MS);
};
/** True when no other version can have been live since the marker was made. */
async function readFence(storage: DurableObjectStorage, now: number): Promise<{ intact: boolean; on: boolean }> {
  const fence = await storage.get<Fence>("availability:fence");
  const on = fence?.on === true;
  if (!fence || now - fence.tickAt > FENCE_STALE_MS) return { intact: false, on };
  // The alarm is late or was dropped: started again.
  if (now - fence.tickAt > 2 * FENCE_TICK_MS) await arm(storage, now, on);
  return { intact: true, on };
}

/** The coordinator's alarm. False: not this instance's alarm. */
export async function handleFenceAlarm(storage: DurableObjectStorage): Promise<boolean> {
  const fence = await storage.get<Fence>("availability:fence");
  if (!fence) return false;
  // Too late to prove anything: left as it is, so the next check finds it stale.
  if (Date.now() - fence.tickAt <= FENCE_STALE_MS) await arm(storage, Date.now(), fence.on === true);
  return true;
}

/** Runs inside the coordinator, under its blockConcurrencyWhile. */
export async function handleAvailabilityAuthority(storage: DurableObjectStorage, action: string, body: Record<string, unknown>): Promise<Response> {
  const now = Date.now();
  if (action === "availability-fence") return Response.json(await readFence(storage, now));
  if (action === "availability-arm") return Response.json({ ok: true, armed: await arm(storage, now, body.on === true).then(() => true) });
  if (action === "availability-suspend") return Response.json({ ok: true, suspended: await suspend(storage, now).then(() => true) });
  if (action === "availability-on") return Response.json({ ok: true, on: await storage.put(ACTIVE, true).then(() => true) });
  if (action === "availability-snapshot") return Response.json(await snapshot(storage, (body.mirrors ?? {}) as Record<string, MirrorRead>, now));
  if (action === "availability-confirm")
    return Response.json(await confirm(storage, String(body.revision ?? ""), (body.rebuilt ?? {}) as Record<string, unknown>, now));
  const record = body.record as AvailabilityRecord;
  if (!AVAILABILITY_RECORDS.includes(record)) return new Response("Unknown record", { status: 400 });
  if (action === "availability-note") return Response.json(await note(storage, record, String(body.id ?? ""), body.finished === true, now));
  if (action !== "availability-save") return new Response("Unknown action", { status: 400 });
  if (!isUsableAvailabilityRecord(record, body.value)) return new Response("Unusable record", { status: 400 });
  return Response.json(await save(storage, record, String(body.base ?? NEVER), body.value, now));
}
