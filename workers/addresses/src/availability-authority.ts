/**
 * The one record that decides whether the owner is available (review of #1346, 27 Dec 2026).
 *
 * The ordinary store (KV) can answer with an old value for about a minute after a save, or with nothing, and
 * two copies in it cannot prove each other. So his rules and saved periods are held here, inside one instance
 * of the existing QuoteLeadCoordinator: a single, strongly consistent place that takes one request at a time.
 * KV keeps a mirror, so that an earlier version of the Worker still works after a rollback.
 *
 * A record is only "current" when nothing newer can still be on its way. Each time the mirror could have been
 * changed by a version that does not know this record (the first release, or after a rollback), the newest
 * value seen is kept as a candidate and "settling" is answered until SETTLE_MS has passed with nothing newer.
 */
import { isUsableAvailabilityRecord, type AvailabilityRecord, type SavedRecord } from "./availability-record-shape";

/** Longer than KV can keep answering with an old value (about 60 seconds). */
export const SETTLE_MS = 2 * 60_000;
/** The five-minute job reads both records, so two missed runs mean this version may not have been the live one. */
export const AWAY_MS = 11 * 60_000;
const SEEN_EVERY_MS = 60_000;

/** What the caller saw in the mirror: a value, or why there is none. */
export type MirrorRead = { value: unknown } | "missing" | "unreadable";
export type AuthorityRead =
  | { state: "current" | "settling"; value: SavedRecord }
  /** Never set up here, and nothing usable in the mirror. */
  | { state: "absent" };
export type AuthoritySave = { state: "saved"; value: SavedRecord } | { state: "conflict" | "settling" };

type Held = { value?: SavedRecord; candidate?: SavedRecord; settleUntil?: number };
const key = (record: AvailabilityRecord) => `availability:${record}`;
const at = (value: SavedRecord) => Date.parse(value.updatedAt);
const NEVER = new Date(0).toISOString();

async function load(storage: DurableObjectStorage, record: AvailabilityRecord, now: number): Promise<Held | null> {
  const seen = await storage.get<number>("availability:seen");
  if (seen !== undefined && now - seen > AWAY_MS)
    for (const each of ["smart-ops:state", "booking:settings"] as const) {
      const held = await storage.get<Held>(key(each));
      if (held) await storage.put(key(each), { ...held, settleUntil: now + SETTLE_MS });
    }
  if (seen === undefined || now - seen > SEEN_EVERY_MS) await storage.put("availability:seen", now);
  return (await storage.get<Held>(key(record))) ?? null;
}

async function read(storage: DurableObjectStorage, record: AvailabilityRecord, mirror: MirrorRead, now: number): Promise<AuthorityRead> {
  const held = await load(storage, record, now);
  const mirrored = typeof mirror === "object" && isUsableAvailabilityRecord(record, mirror.value) ? mirror.value : null;
  const known = held?.candidate ?? held?.value;
  if (mirrored && (!known || at(mirrored) > at(known))) {
    // Saved by a version that does not know this record.
    await storage.put(key(record), { ...held, candidate: mirrored, settleUntil: now + SETTLE_MS });
    return { state: "settling", value: mirrored };
  }
  if (!held || !known) return { state: "absent" };
  if (held.settleUntil === undefined) return { state: "current", value: known };
  if (now < held.settleUntil || mirror === "unreadable") return { state: "settling", value: known };
  await storage.put(key(record), { value: known });
  return { state: "current", value: known };
}

async function save(storage: DurableObjectStorage, record: AvailabilityRecord, base: string, value: SavedRecord, now: number): Promise<AuthoritySave> {
  const held = await load(storage, record, now);
  if (held?.settleUntil !== undefined) return { state: "settling" };
  // `base` is what he was looking at. If it has changed since, saving would undo the other change.
  if (base !== (held?.value?.updatedAt ?? NEVER)) return { state: "conflict" };
  const saved = { ...value, updatedAt: new Date(Math.max(now, held?.value ? at(held.value) + 1 : 0)).toISOString() };
  await storage.put(key(record), { value: saved });
  return { state: "saved", value: saved };
}

/** Runs inside the coordinator, under its blockConcurrencyWhile. */
export async function handleAvailabilityAuthority(storage: DurableObjectStorage, action: string, body: Record<string, unknown>): Promise<Response> {
  const record = body.record as AvailabilityRecord;
  if (record !== "smart-ops:state" && record !== "booking:settings") return new Response("Unknown record", { status: 400 });
  if (action === "availability-read") return Response.json(await read(storage, record, body.mirror as MirrorRead, Date.now()));
  if (!isUsableAvailabilityRecord(record, body.value)) return new Response("Unusable record", { status: 400 });
  return Response.json(await save(storage, record, String(body.base ?? NEVER), body.value, Date.now()));
}
