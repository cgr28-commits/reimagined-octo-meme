/**
 * STAGING ONLY (PR #1196 rehearsal). Shared helpers: an in-memory KV with real expiry times and a
 * controllable clock, used to build realistic staging data with the real Worker code.
 * Not used by the live Worker or the website.
 */
import assert from "node:assert/strict";
import { savePaidBookingRecord, getPaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import * as tracking from "../workers/addresses/src/tracking-store";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import type { TrackingJobRecord } from "../shared/tracking";

// ---------- controllable clock ----------
export const RealDate = Date;
export let now = RealDate.parse("2026-11-01T12:00:00Z");
class FakeDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(now);
    else super(...(args as [string]));
  }
  static now() {
    return now;
  }
}
globalThis.Date = FakeDate as unknown as DateConstructor;
export const setNow = (t: number) => {
  now = t;
};
export const at = (day: string, time = "12:00") => {
  now = RealDate.parse(`${day}T${time}:00Z`);
};

// Deterministic tracking tokens, so two runs of one scenario can be compared record for record.
let seed = 1;
export const resetSeed = () => {
  seed = 1;
};
crypto.getRandomValues = (<T extends ArrayBufferView | null>(array: T): T => {
  const bytes = array as unknown as Uint8Array;
  for (let i = 0; i < bytes.length; i++) {
    seed = (seed + 0x6d2b79f5) | 0; // mulberry32
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    bytes[i] = ((t ^ (t >>> 14)) >>> 24) & 0xff;
  }
  return array;
}) as typeof crypto.getRandomValues;

// ---------- in-memory KV with expiry and lookup counting ----------
type Entry = { v: string; expiresAt: number };
export class MemoryKV {
  map = new Map<string, Entry>();
  ops = 0;
  private alive(key: string): Entry | undefined {
    const entry = this.map.get(key);
    if (entry && entry.expiresAt <= now) {
      this.map.delete(key);
      return undefined;
    }
    return entry;
  }
  async get(key: string, type?: unknown) {
    this.ops++;
    // One-off index backfills are treated as already done, as they are in production.
    if (/backfilled/i.test(key)) return "done";
    const entry = this.alive(key);
    if (!entry) return null;
    const json = type === "json" || (typeof type === "object" && (type as { type?: string })?.type === "json");
    return json ? JSON.parse(entry.v) : entry.v;
  }
  async put(key: string, value: string, options?: { expirationTtl?: number }) {
    this.ops++;
    this.map.set(key, {
      v: String(value),
      expiresAt: options?.expirationTtl ? now + options.expirationTtl * 1000 : Infinity,
    });
  }
  async delete(key: string) {
    this.ops++;
    this.map.delete(key);
  }
  async list(options: { prefix?: string } = {}) {
    this.ops++;
    const prefix = options.prefix ?? "";
    const keys = [...this.map.keys()].filter((k) => k.startsWith(prefix) && this.alive(k));
    return { keys: keys.map((name) => ({ name })), list_complete: true, cursor: "" };
  }
  has(key: string) {
    return Boolean(this.alive(key));
  }
  drop(key: string) {
    this.map.delete(key);
  }
  bookingSnapshot() {
    return [...this.map]
      .filter(([k]) => k.startsWith("booking:ref:"))
      .map(([k, e]) => k + e.v)
      .sort()
      .join("\n");
  }
}
export const asKV = (s: MemoryKV) => s as unknown as KVNamespace;

// ---------- booking helpers (mirror the live flows) ----------
export function base(overrides: Partial<PaidBookingRecord> = {}): PaidBookingRecord {
  return {
    paymentReference: "pi_x1",
    customerReference: "MAT-0001",
    createdAt: new Date().toISOString(),
    status: "confirmed",
    paymentStatus: "paid",
    paymentMethod: "FULL_ONLINE",
    amount: 200,
    originalAmount: 200,
    amountPaidLabel: "£200.00",
    customerName: "Test Customer",
    customerEmail: "t@example.com",
    mobileNumber: "07000000000",
    pickupLabel: "Home",
    dropoffLabel: "Airport",
    tripLabel: "Airport",
    tripDate: "2026-11-20",
    tripTime: "10:00",
    returnJourney: false,
    calendarEventIds: [],
    ...overrides,
  } as unknown as PaidBookingRecord;
}

export async function make(s: MemoryKV, booking: PaidBookingRecord): Promise<TrackingJobRecord> {
  await savePaidBookingRecord(asKV(s), booking);
  const job = await tracking.createTrackingJobFromBooking(
    asKV(s),
    booking as never,
    booking.paymentReference,
  );
  assert.ok(job, "tracking job created");
  const stored = await getPaidBookingRecord(asKV(s), booking.paymentReference);
  await savePaidBookingRecord(asKV(s), { ...stored!, trackingToken: job.token });
  return job;
}

export async function legJob(s: MemoryKV, outbound: TrackingJobRecord, leg: "outbound" | "return") {
  const out = await tracking.getTrackingJob(asKV(s), outbound.token);
  assert.ok(out);
  if (leg === "outbound") return out;
  const ret = await tracking.getTrackingJob(asKV(s), out.pairedToken!);
  return ret;
}

export async function complete(s: MemoryKV, outbound: TrackingJobRecord, leg: "outbound" | "return", iso: string) {
  const job = await legJob(s, outbound, leg);
  if (!job) return;
  await tracking.saveTrackingJob(asKV(s), { ...job, journeyStatus: "completed", journeyCompletedAt: iso } as TrackingJobRecord);
  const rec = await getPaidBookingRecord(asKV(s), job.paymentReference!);
  await savePaidBookingRecord(
    asKV(s),
    { ...rec!, ...(leg === "return" ? { returnCompletedAt: iso } : { outboundCompletedAt: iso }) },
  );
}

/** What the live booking edit does: booking first, then only the main (outbound) tracking record. */
export async function edit(s: MemoryKV, ref: string, fields: Partial<PaidBookingRecord>) {
  const rec = (await getPaidBookingRecord(asKV(s), ref))!;
  const updated = { ...rec, ...fields } as PaidBookingRecord;
  await savePaidBookingRecord(asKV(s), updated, {
    previousTripDate: rec.tripDate,
    previousReturnDate: rec.returnDate,
  });
  const job = (await tracking.getTrackingJob(asKV(s), updated.trackingToken!))!;
  const prev = job.tripDate;
  await tracking.saveTrackingJob(asKV(s), { ...job, tripDate: updated.tripDate, tripTime: updated.tripTime } as TrackingJobRecord);
  if (updated.tripDate !== prev) await tracking.reindexTrackingJobDate(asKV(s), job.token, prev, updated.tripDate);
}

