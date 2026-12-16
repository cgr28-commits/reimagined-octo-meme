/**
 * Booking lookup: one shared tracking search per paid-bookings request.
 *
 * Ports the nine reschedule / missing-index scenarios from booking-fix-package-v3. Each scenario
 * runs four Owner Dashboard list queries against an in-memory store with real expiry times, using
 * the real Worker code (paid-booking store, tracking store and list handler).
 *
 * Checks:
 *  - no booking record is changed by listing;
 *  - the shared search returns exactly what the per-booking search returns;
 *  - a return leg filed under its old date is still found after the index expires;
 *  - historical completion dates are preserved;
 *  - many bookings without an index cause one search, not one per booking.
 *
 * Optional baseline comparison against another version of the code:
 *   LOOKUP_BASELINE_OUT=file.json npx tsx scripts/check-booking-lookup-shared-search.ts   (old code)
 *   LOOKUP_BASELINE_IN=file.json  npx tsx scripts/check-booking-lookup-shared-search.ts   (new code)
 *
 * Run: npx tsx scripts/check-booking-lookup-shared-search.ts
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { handlePaidBookingsListRequest } from "../workers/addresses/src/paid-booking-handlers";
import { savePaidBookingRecord, getPaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import * as tracking from "../workers/addresses/src/tracking-store";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import type { TrackingJobRecord } from "../shared/tracking";

// ---------- controllable clock ----------
const RealDate = Date;
let now = RealDate.parse("2026-11-01T12:00:00Z");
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
const at = (day: string, time = "12:00") => {
  now = RealDate.parse(`${day}T${time}:00Z`);
};
globalThis.fetch = (async () => new Response("{}", { status: 503 })) as typeof fetch;

// Deterministic tracking tokens, so two runs of one scenario can be compared record for record.
let seed = 1;
const resetSeed = () => {
  seed = 1;
};
// mulberry32: deterministic, and no repeats at the volumes used here (the low bits of a plain LCG repeat quickly).
crypto.getRandomValues = (<T extends ArrayBufferView | null>(array: T): T => {
  const bytes = array as unknown as Uint8Array;
  for (let i = 0; i < bytes.length; i++) {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    bytes[i] = ((t ^ (t >>> 14)) >>> 24) & 0xff;
  }
  return array;
}) as typeof crypto.getRandomValues;

// ---------- in-memory KV with expiry and lookup counting ----------
type Entry = { v: string; expiresAt: number };
class MemoryKV {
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
const asKV = (s: MemoryKV) => s as unknown as KVNamespace;

// ---------- booking helpers (mirror the live flows) ----------
function base(overrides: Partial<PaidBookingRecord> = {}): PaidBookingRecord {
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

async function make(s: MemoryKV, booking: PaidBookingRecord): Promise<TrackingJobRecord> {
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

async function legJob(s: MemoryKV, outbound: TrackingJobRecord, leg: "outbound" | "return") {
  const out = await tracking.getTrackingJob(asKV(s), outbound.token);
  assert.ok(out);
  if (leg === "outbound") return out;
  const ret = await tracking.getTrackingJob(asKV(s), out.pairedToken!);
  assert.ok(ret, "return leg exists");
  return ret;
}

async function complete(s: MemoryKV, outbound: TrackingJobRecord, leg: "outbound" | "return", iso: string) {
  const job = await legJob(s, outbound, leg);
  await tracking.saveTrackingJob(asKV(s), { ...job, journeyStatus: "completed", journeyCompletedAt: iso } as TrackingJobRecord);
  const rec = await getPaidBookingRecord(asKV(s), job.paymentReference!);
  await savePaidBookingRecord(
    asKV(s),
    { ...rec!, ...(leg === "return" ? { returnCompletedAt: iso } : { outboundCompletedAt: iso }) },
  );
}

/** What the live booking edit does: booking first, then only the main (outbound) tracking record. */
async function edit(s: MemoryKV, ref: string, fields: Partial<PaidBookingRecord>) {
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

const pickKeys = [
  "paymentReference", "tripDate", "returnDate", "journeyStatus", "outboundJourneyStatus",
  "returnJourneyStatus", "allLegsCompleted", "journeyCompletedAt", "outboundCompletedAt",
  "returnCompletedAt", "nextUnfinishedLegDate", "status", "paymentStatus", "amount", "amountRefunded",
] as const;
type Picked = Record<string, unknown>;
const pick = (b: Record<string, unknown>): Picked => Object.fromEntries(pickKeys.map((k) => [k, b[k]]));

async function ask(s: MemoryKV, query: string) {
  const before = s.bookingSnapshot();
  s.ops = 0;
  const res = await handlePaidBookingsListRequest(
    new Request("https://x/paid-bookings?" + query, { headers: { "X-Owner-Key": "k" } }),
    { TRACKING_STORE: asKV(s), OWNER_ACCESS_KEY: "k" } as never,
    null,
  );
  const body = (await res.json()) as { count?: number; bookings?: Record<string, unknown>[] };
  assert.equal(res.status, 200, `paid-bookings ${query} answered ${res.status}`);
  assert.equal(s.bookingSnapshot(), before, "a booking record changed while listing");
  return { n: body.count, b: (body.bookings ?? []).map(pick), ops: s.ops };
}

const QUERIES = [
  "mode=upcoming&pastDays=349&futureDays=120&limit=400", // Money page
  "mode=upcoming&pastDays=31&futureDays=1&limit=250", // Past jobs
  "mode=upcoming&pastDays=1&futureDays=120&limit=250", // Upcoming jobs
  "mode=recent&days=90&limit=200",
];
const lose = (s: MemoryKV) => s.drop("track:ref:pi_x1");

type Scenario = (s: MemoryKV) => Promise<void>;
const SCENARIOS: Record<string, Scenario> = {
  "rescheduled outbound, index present": async (s) => {
    at("2026-11-10"); await make(s, base()); await edit(s, "pi_x1", { tripDate: "2026-12-01" }); at("2026-12-15");
  },
  "rescheduled outbound, index missing": async (s) => {
    at("2026-11-10"); const j = await make(s, base()); await edit(s, "pi_x1", { tripDate: "2026-12-01" });
    at("2026-12-01"); await complete(s, j, "outbound", "2026-12-01T12:00:00Z"); lose(s); at("2026-12-15");
  },
  "one-way, index missing": async (s) => {
    at("2026-11-10"); const j = await make(s, base());
    at("2026-11-20"); await complete(s, j, "outbound", "2026-11-20T12:00:00Z"); lose(s); at("2026-12-15");
  },
  "return booking, dates unchanged, index missing": async (s) => {
    at("2026-11-10"); const j = await make(s, base({ returnJourney: true, returnDate: "2026-12-05", returnTime: "10:00" }));
    at("2026-11-20"); await complete(s, j, "outbound", "2026-11-20T12:00:00Z");
    at("2026-12-05"); await complete(s, j, "return", "2026-12-05T12:00:00Z"); lose(s); at("2026-12-15");
  },
  "changed return date, index present": async (s) => {
    at("2026-11-10"); const j = await make(s, base({ returnJourney: true, returnDate: "2026-11-28", returnTime: "10:00" }));
    await edit(s, "pi_x1", { returnDate: "2026-12-05" });
    at("2026-11-20"); await complete(s, j, "outbound", "2026-11-20T12:00:00Z");
    at("2026-12-05"); await complete(s, j, "return", "2026-12-05T12:00:00Z"); at("2026-12-15");
  },
  "changed return date, index missing": async (s) => {
    at("2026-11-10"); const j = await make(s, base({ returnJourney: true, returnDate: "2026-11-28", returnTime: "10:00" }));
    await edit(s, "pi_x1", { returnDate: "2026-12-05" });
    at("2026-11-20"); await complete(s, j, "outbound", "2026-11-20T12:00:00Z");
    at("2026-12-05"); await complete(s, j, "return", "2026-12-05T12:00:00Z"); lose(s); at("2026-12-15");
  },
  "changed return date, index expired naturally": async (s) => {
    at("2026-10-20"); const j = await make(s, base({ returnJourney: true, returnDate: "2026-11-28", returnTime: "10:00" }));
    at("2026-11-05"); await edit(s, "pi_x1", { returnDate: "2026-12-03" });
    // Someone else books the old return date, which keeps that day's list alive.
    at("2026-11-10"); const other = base({ paymentReference: "pi_x2", customerReference: "MAT-0002", tripDate: "2026-11-28" });
    await savePaidBookingRecord(asKV(s), other); await tracking.createTrackingJobFromBooking(asKV(s), other as never, "pi_x2");
    at("2026-11-20"); await complete(s, j, "outbound", "2026-11-20T12:00:00Z");
    at("2026-12-03"); await complete(s, j, "return", "2026-12-03T12:00:00Z");
    at("2026-12-15"); assert.equal(s.has("track:ref:pi_x1"), false, "the index should have expired by itself");
  },
  "tracking record filed under a different date, index missing": async (s) => {
    at("2026-11-10"); const j = await make(s, base({ tripDate: "2026-12-10" }));
    const rec = (await getPaidBookingRecord(asKV(s), "pi_x1"))!;
    await savePaidBookingRecord(asKV(s), { ...rec, trackingToken: "" });
    const x = (await tracking.getTrackingJob(asKV(s), j.token))!;
    await tracking.saveTrackingJob(asKV(s), { ...x, tripDate: "2026-12-08", journeyStatus: "completed", journeyCompletedAt: "2026-12-08T12:00:00Z" } as TrackingJobRecord);
    await tracking.reindexTrackingJobDate(asKV(s), j.token, "2026-12-10", "2026-12-08"); lose(s); at("2026-12-15");
  },
  "historical completed journey, tracking record gone": async (s) => {
    at("2026-09-01"); const j = await make(s, base({ tripDate: "2026-09-05" }));
    at("2026-09-05"); await complete(s, j, "outbound", "2026-09-05T12:00:00Z"); at("2026-12-15");
  },
};

async function runScenario(name: string) {
  const results: { n?: number; b: Picked[]; ops: number }[] = [];
  for (const q of QUERIES) {
    const s = new MemoryKV();
    resetSeed();
    await SCENARIOS[name](s);
    results.push(await ask(s, q));
  }
  return results;
}

let failures = 0;
async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`OK    ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL  ${name}\n      ${(error as Error).message.split("\n").join("\n      ")}`);
  }
}

const baselineIn = process.env.LOOKUP_BASELINE_IN;
const baselineOut = process.env.LOOKUP_BASELINE_OUT;
const baseline: Record<string, { n?: number; b: Picked[]; ops: number }[]> = baselineIn
  ? JSON.parse(readFileSync(baselineIn, "utf8"))
  : {};
const collected: typeof baseline = {};

async function main() {
console.log("=== Nine reschedule / missing-index scenarios ===");
for (const name of Object.keys(SCENARIOS)) {
  await check(name, async () => {
    const res = await runScenario(name);
    collected[name] = res;
    if (baselineIn) {
      const strip = (x: unknown) => JSON.parse(JSON.stringify(x));
      assert.deepEqual(
        strip(res.map(({ n, b }) => ({ n, b }))),
        strip(baseline[name].map(({ n, b }) => ({ n, b }))),
        "answer differs from the baseline (live) code",
      );
    }
    const money = res[0].b.find((b) => b.paymentReference === "pi_x1");
    if (/changed return date|return booking/.test(name)) {
      assert.ok(money, "return booking listed on the Money page query");
      assert.equal(money.returnJourneyStatus, "completed", "return leg keeps its completed status");
      assert.equal(money.outboundJourneyStatus, "completed", "outbound leg keeps its completed status");
    }
    if (/historical/.test(name)) {
      assert.equal(money?.outboundCompletedAt, "2026-09-05T12:00:00Z", "historical completion date preserved");
    }
  });
}

console.log("\n=== Shared search equals the per-booking search ===");
for (const name of Object.keys(SCENARIOS)) {
  await check(`same tracking jobs: ${name}`, async () => {
    const a = new MemoryKV(); resetSeed(); await SCENARIOS[name](a);
    const b = new MemoryKV(); resetSeed(); await SCENARIOS[name](b);
    for (const ref of ["pi_x1", "pi_x2", "pi_none"]) {
      const perBooking = await tracking.findTrackingJobsByPaymentReference(asKV(a), ref);
      const shared = await tracking.findTrackingJobsByPaymentReference(asKV(b), ref, tracking.sharedTrackingSearch(asKV(b)));
      assert.deepEqual(shared, perBooking, `different jobs for ${ref}`);
    }
    assert.deepEqual([...b.map.keys()].sort(), [...a.map.keys()].sort(), "different keys written (index repair)");
  });
}

console.log("\n=== One search per request, not one per booking ===");
await check("40 bookings without an index: shared search runs once", async () => {
  const s = new MemoryKV();
  at("2026-11-01");
  for (let i = 0; i < 40; i++) {
    const day = `2026-11-${String(2 + (i % 25)).padStart(2, "0")}`;
    const ref = `pi_bulk${i}`;
    await make(s, base({ paymentReference: ref, customerReference: `MAT-1${String(i).padStart(3, "0")}`, tripDate: day }));
    s.drop(`track:ref:${ref}`);
  }
  at("2026-12-15");
  let rangeCalls = 0;
  const shared = tracking.sharedTrackingSearch(asKV(s));
  const counted = () => { rangeCalls++; return shared(); };
  const jobs = await Promise.all(
    Array.from({ length: 40 }, (_, i) => tracking.findTrackingJobsByPaymentReference(asKV(s), `pi_bulk${i}`, counted)),
  );
  assert.ok(jobs.every((j) => j.length === 1), "every booking finds its tracking record");
  assert.equal(rangeCalls, 40, "each booking asks");
  // The search itself: the second call returns the same promise, so the store is read once.
  assert.strictEqual(shared(), shared(), "search is shared, not repeated");
  const r = await ask(s, QUERIES[0]);
  assert.equal(r.n, 40);
  // 106 day-index reads alone would be 4,240 for 40 separate searches.
  assert.ok(r.ops < 1000, `Money page lookups ${r.ops} should be well under 40 separate searches`);
  console.log(`      Money page lookups for 40 bookings with no index: ${r.ops}`);
});

console.log("\n=== Lookup counts (Money page query) ===");
for (const name of Object.keys(SCENARIOS)) {
  const ops = collected[name]?.[0]?.ops;
  const was = baseline[name]?.[0]?.ops;
  console.log(`      ${name}: ${ops}${was !== undefined ? ` (baseline ${was})` : ""}`);
}

if (baselineOut) writeFileSync(baselineOut, JSON.stringify(collected, null, 1));

if (failures) {
  console.log(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("\nAll booking lookup checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
