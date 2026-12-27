/**
 * The one record that decides whether the owner is available (Dot's reviews of #1346, 27 Dec 2026).
 *
 * The ordinary store (KV) can answer with an old value for about a minute after a save, or with nothing, and
 * two copies in it cannot prove each other. So his rules and saved periods are held here, inside the existing
 * QuoteLeadCoordinator: strongly consistent, one request at a time. KV keeps a mirror for earlier versions.
 *
 * Confirmed: every change since he confirmed it was made here. Only the owner can confirm (his dashboard).
 * It is unconfirmed on the first release, if the record is ever lost, if the mirror holds something newer, or
 * if another version of the Worker may have been live. Time alone never makes it confirmed again.
 *
 * The fence notices another version. A second instance holds a marker and ticks by an alarm every FENCE_TICK_MS.
 * Alarms run the code that is live, and in every version before this one the alarm wipes the instance: after a
 * rollback the marker is gone. It proves nothing about versions live for less than one tick.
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
export type AuthoritySave = { state: "saved"; value: SavedRecord } | { state: "conflict" | "settling" };
export type AuthorityConfirm = { state: "confirmed" | "changed" | "settling" };

type Held = { value?: SavedRecord; before?: SavedRecord; unconfirmedSince?: number };
const key = (record: AvailabilityRecord) => `availability:${record}`;
const at = (value: SavedRecord) => Date.parse(value.updatedAt);
const answer = (held: Held): AuthorityRead =>
  held.unconfirmedSince === undefined
    ? { confirmed: true, value: held.value }
    : { confirmed: false, value: held.value, before: held.before, readyAt: held.unconfirmedSince + SETTLE_MS };

async function read(storage: DurableObjectStorage, record: AvailabilityRecord, mirror: MirrorRead, now: number): Promise<AuthorityRead> {
  const held = await storage.get<Held>(key(record));
  const mirrored = typeof mirror === "object" && isUsableAvailabilityRecord(record, mirror.value) ? mirror.value : undefined;
  if (held && !(mirrored && (!held.value || at(mirrored) > at(held.value)))) return answer(held);
  // First look, or saved by a version that does not know this record.
  const next: Held = { value: mirrored, before: held?.before ?? held?.value, unconfirmedSince: now };
  await storage.put(key(record), next);
  return answer(next);
}

async function save(storage: DurableObjectStorage, record: AvailabilityRecord, base: string, value: SavedRecord, now: number): Promise<AuthoritySave> {
  const held = await storage.get<Held>(key(record));
  // A newer change made elsewhere may not have appeared yet: saving now could undo it.
  if (!held || (held.unconfirmedSince !== undefined && now < held.unconfirmedSince + SETTLE_MS)) return { state: "settling" };
  // `base` is the record this change was made to. If it has changed since, saving would undo the other change.
  if (base !== (held.value?.updatedAt ?? NEVER)) return { state: "conflict" };
  const saved = { ...value, updatedAt: new Date(Math.max(now, held.value ? at(held.value) + 1 : 0)).toISOString() };
  await storage.put(key(record), { ...held, value: saved });
  return { state: "saved", value: saved };
}

/** The owner has looked at both records as they stand. `values` is used only for one that is lost or damaged. */
async function confirm(storage: DurableObjectStorage, shown: Record<string, string>, values: Record<string, unknown>, now: number): Promise<AuthorityConfirm> {
  const next: Record<string, Held> = {};
  for (const record of AVAILABILITY_RECORDS) {
    const held = await storage.get<Held>(key(record));
    if (!held || shown[record] !== (held.value?.updatedAt ?? NEVER)) return { state: "changed" };
    if (held.unconfirmedSince !== undefined && now < held.unconfirmedSince + SETTLE_MS) return { state: "settling" };
    const rebuilt = held.value ?? { ...(values[record] as object), updatedAt: new Date(now).toISOString() };
    if (!isUsableAvailabilityRecord(record, rebuilt)) return { state: "changed" };
    next[key(record)] = { value: rebuilt };
  }
  for (const [name, held] of Object.entries(next)) await storage.put(name, held);
  return { state: "confirmed" };
}

async function suspend(storage: DurableObjectStorage, now: number): Promise<void> {
  for (const record of AVAILABILITY_RECORDS) {
    const held = await storage.get<Held>(key(record));
    if (held) await storage.put(key(record), { ...held, before: held.before ?? held.value, unconfirmedSince: now });
  }
}

type Fence = { tickAt: number };
const arm = async (storage: DurableObjectStorage, now: number) => {
  await storage.put("availability:fence", { tickAt: now } satisfies Fence);
  await storage.setAlarm(now + FENCE_TICK_MS);
};
/** True when no other version can have been live since the marker was made. */
async function fenceIntact(storage: DurableObjectStorage, now: number): Promise<boolean> {
  const fence = await storage.get<Fence>("availability:fence");
  if (!fence || now - fence.tickAt > FENCE_STALE_MS) return false;
  // The alarm is late or was dropped: started again.
  if (now - fence.tickAt > 2 * FENCE_TICK_MS) await arm(storage, now);
  return true;
}

/** The coordinator's alarm. False: not this instance's alarm. */
export async function handleFenceAlarm(storage: DurableObjectStorage): Promise<boolean> {
  const fence = await storage.get<Fence>("availability:fence");
  if (!fence) return false;
  // Too late to prove anything: left as it is, so the next check finds it stale.
  if (Date.now() - fence.tickAt <= FENCE_STALE_MS) await arm(storage, Date.now());
  return true;
}

/** Runs inside the coordinator, under its blockConcurrencyWhile. */
export async function handleAvailabilityAuthority(storage: DurableObjectStorage, action: string, body: Record<string, unknown>): Promise<Response> {
  const now = Date.now();
  if (action === "availability-fence") return Response.json({ intact: await fenceIntact(storage, now) });
  if (action === "availability-arm") return Response.json({ ok: true, armed: await arm(storage, now).then(() => true) });
  if (action === "availability-suspend") return Response.json({ ok: true, suspended: await suspend(storage, now).then(() => true) });
  if (action === "availability-confirm")
    return Response.json(await confirm(storage, (body.shown ?? {}) as Record<string, string>, (body.values ?? {}) as Record<string, unknown>, now));
  const record = body.record as AvailabilityRecord;
  if (!AVAILABILITY_RECORDS.includes(record)) return new Response("Unknown record", { status: 400 });
  if (action === "availability-read") return Response.json(await read(storage, record, body.mirror as MirrorRead, now));
  if (action !== "availability-save") return new Response("Unknown action", { status: 400 });
  if (!isUsableAvailabilityRecord(record, body.value)) return new Response("Unusable record", { status: 400 });
  return Response.json(await save(storage, record, String(body.base ?? NEVER), body.value, now));
}
