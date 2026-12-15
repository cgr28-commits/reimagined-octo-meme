/**
 * STAGING ONLY (PR #1196 rehearsal). Builds made-up bookings with the real Worker code in memory,
 * replaying their history day by day so records expire exactly as they do live (tracking records
 * and the payment-reference index after 45 days). Writes a Workers KV bulk-upload file.
 * Every key gets a 3-day expiry on staging, so the data removes itself.
 *
 *   npx tsx scripts/lookup-staging-seed.ts <dataset> <out.json> [today=YYYY-MM-DD]
 *   datasets: scenarios  (nine reschedule / missing-index cases + 110 old completed bookings, DEPLOY.md)
 *             year:<n>   (n bookings spread over the Money page window: 349 days back, 120 ahead)
 *
 * Also writes <out.json>.meta.json: booking references by role, for the probe.
 */
import { writeFileSync } from "node:fs";
import type { TrackingJobRecord } from "../shared/tracking";
import * as tracking from "../workers/addresses/src/tracking-store";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { MemoryKV, RealDate, asKV, at, base, complete, edit, make, resetSeed, setNow } from "./lookup-staging-lib";

const [dataset = "scenarios", outFile = "/tmp/seed.json", todayArg] = process.argv.slice(2);
const today =
  todayArg ??
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new RealDate());
const T = RealDate.parse(`${today}T12:00:00Z`);
const dayOf = (t: number) => new RealDate(t).toISOString().slice(0, 10);
const rel = (d: number) => dayOf(T + d * 864e5);
const STAGING_TTL = 3 * 86400;

type Meta = Record<string, string[]>;
const meta: Meta = {};
const tag = (role: string, ref: string) => (meta[role] ??= []).push(ref);

/** Union of several in-memory stores: shared list keys (day / trip indexes) are merged, the latest expiry kept. */
function mergeInto(target: MemoryKV, src: MemoryKV) {
  for (const [key, entry] of src.map) {
    const have = target.map.get(key);
    if (!have) { target.map.set(key, { ...entry }); continue; }
    let a: unknown, b: unknown;
    try { a = JSON.parse(have.v); b = JSON.parse(entry.v); } catch { /* not lists */ }
    if (!Array.isArray(a) || !Array.isArray(b)) throw new Error(`seed clash on ${key}`);
    target.map.set(key, { v: JSON.stringify([...new Set([...a, ...b])]), expiresAt: Math.max(have.expiresAt, entry.expiresAt) });
  }
}

async function scenarios(all: MemoryKV) {
  // Each case runs in its own store with its own history, then the stores are merged, so no case
  // sees another's writes out of time order.
  let s = new MemoryKV();
  // Same nine cases as scripts/check-booking-lookup-shared-search.ts, with dates relative to today.
  type Run = (ref: string, cref: string) => Promise<void>;
  const lose = (ref: string) => s.drop(`track:ref:${ref}`);
  const go = (d: number) => at(rel(d));
  const list: Array<[string, Run]> = [
    ["rescheduled-outbound-index-present", async (ref, c) => { go(-35); await make(s, base({ paymentReference: ref, customerReference: c, tripDate: rel(-25) })); await edit(s, ref, { tripDate: rel(-14) }); }],
    ["rescheduled-outbound-index-missing", async (ref, c) => { go(-35); const j = await make(s, base({ paymentReference: ref, customerReference: c, tripDate: rel(-25) })); await edit(s, ref, { tripDate: rel(-14) }); go(-14); await complete(s, j, "outbound", `${rel(-14)}T12:00:00Z`); lose(ref); }],
    ["one-way-index-missing", async (ref, c) => { go(-35); const j = await make(s, base({ paymentReference: ref, customerReference: c, tripDate: rel(-25) })); go(-25); await complete(s, j, "outbound", `${rel(-25)}T12:00:00Z`); lose(ref); }],
    ["return-unchanged-index-missing", async (ref, c) => { go(-35); const j = await make(s, base({ paymentReference: ref, customerReference: c, tripDate: rel(-25), returnJourney: true, returnDate: rel(-10), returnTime: "10:00" })); go(-25); await complete(s, j, "outbound", `${rel(-25)}T12:00:00Z`); go(-10); await complete(s, j, "return", `${rel(-10)}T12:00:00Z`); lose(ref); }],
    ["return-changed-index-present", async (ref, c) => { go(-35); const j = await make(s, base({ paymentReference: ref, customerReference: c, tripDate: rel(-25), returnJourney: true, returnDate: rel(-17), returnTime: "10:00" })); await edit(s, ref, { returnDate: rel(-10) }); go(-25); await complete(s, j, "outbound", `${rel(-25)}T12:00:00Z`); go(-10); await complete(s, j, "return", `${rel(-10)}T12:00:00Z`); }],
    ["return-changed-index-missing", async (ref, c) => { go(-35); const j = await make(s, base({ paymentReference: ref, customerReference: c, tripDate: rel(-25), returnJourney: true, returnDate: rel(-17), returnTime: "10:00" })); await edit(s, ref, { returnDate: rel(-10) }); go(-25); await complete(s, j, "outbound", `${rel(-25)}T12:00:00Z`); go(-10); await complete(s, j, "return", `${rel(-10)}T12:00:00Z`); lose(ref); }],
    ["return-changed-index-expired", async (ref, c) => { go(-56); const j = await make(s, base({ paymentReference: ref, customerReference: c, tripDate: rel(-25), returnJourney: true, returnDate: rel(-17), returnTime: "10:00" })); go(-40); await edit(s, ref, { returnDate: rel(-12) }); go(-25); await complete(s, j, "outbound", `${rel(-25)}T12:00:00Z`); go(-12); await complete(s, j, "return", `${rel(-12)}T12:00:00Z`); }],
    ["tracking-under-other-date-index-missing", async (ref, c) => { go(-35); const j = await make(s, base({ paymentReference: ref, customerReference: c, tripDate: rel(-5) })); const rec = await (await import("../workers/addresses/src/paid-booking-store")).getPaidBookingRecord(asKV(s), ref); await savePaidBookingRecord(asKV(s), { ...rec!, trackingToken: "" }); const x = (await tracking.getTrackingJob(asKV(s), j.token))!; await tracking.saveTrackingJob(asKV(s), { ...x, tripDate: rel(-7), journeyStatus: "completed", journeyCompletedAt: `${rel(-7)}T12:00:00Z` } as TrackingJobRecord); await tracking.reindexTrackingJobDate(asKV(s), j.token, rel(-5), rel(-7)); lose(ref); }],
    ["historical-completed-tracking-gone", async (ref, c) => { go(-110); const j = await make(s, base({ paymentReference: ref, customerReference: c, tripDate: rel(-100) })); go(-100); await complete(s, j, "outbound", `${rel(-100)}T12:00:00Z`); }],
  ];
  let k = 0;
  for (const [role, run] of list) {
    k++;
    const ref = `STGLOOKUP-SC${k}`;
    s = new MemoryKV();
    await run(ref, `MAT-LS${k}`);
    if (role === "return-changed-index-expired") {
      // Another customer books the old return date, which keeps that day's list alive (as in the package test).
      go(-35);
      const other = base({ paymentReference: "STGLOOKUP-OTHER", customerReference: "MAT-LSO", tripDate: rel(-17) });
      await savePaidBookingRecord(asKV(s), other);
      await tracking.createTrackingJobFromBooking(asKV(s), other as never, "STGLOOKUP-OTHER");
    }
    mergeInto(all, s);
    tag(role, ref);
  }
  s = new MemoryKV();
  // A future return booking for the live edit test on staging (return date changed through the owner API).
  go(-2);
  await make(s, base({ paymentReference: "STGLOOKUP-EDIT", customerReference: "MAT-LSE", tripDate: rel(3), returnJourney: true, returnDate: rel(10), returnTime: "15:00" }));
  tag("edit-test", "STGLOOKUP-EDIT");
  mergeInto(all, s);
  s = new MemoryKV();

  // DEPLOY.md seed: 110 completed bookings 50 to 110 days ago, whose tracking records have expired.
  for (let i = 0; i < 110; i++) {
    const trip = rel(-50 - (i % 60));
    const ref = `STGLOOKUP-OLD${String(i).padStart(3, "0")}`;
    setNow(RealDate.parse(`${trip}T08:00:00Z`) - 2 * 864e5);
    await savePaidBookingRecord(asKV(s), base({ paymentReference: ref, customerReference: `MAT-LO${i}`, tripDate: trip, amount: 50, originalAmount: 50, amountPaidLabel: "£50.00", createdAt: new Date().toISOString(), outboundCompletedAt: `${trip}T11:00:00Z` }));
    tag("old-completed", ref);
  }
  mergeInto(all, s);
}

async function year(s: MemoryKV, n: number) {
  type Ev = { t: number; run: () => Promise<void> };
  const evs: Ev[] = [];
  const start = T - 349 * 864e5;
  const end = T + 120 * 864e5;
  const jobs = new Map<string, TrackingJobRecord>();
  for (let i = 0; i < n; i++) {
    const trip = start + Math.floor(((end - start) * i) / n);
    const tripDay = dayOf(trip);
    const made = Math.min(trip - 3 * 864e5, T - 3600e3);
    const ref = `STGLOOKUP-Y${String(i).padStart(4, "0")}`;
    const ret = i % 3 === 0;
    const retT = trip + 7 * 864e5;
    const changed = ret && i % 10 === 0;
    const rT = changed ? retT + 2 * 864e5 : retT;
    tag(ret ? (changed ? "year-return-changed" : "year-return") : "year-oneway", ref);
    evs.push({
      t: made,
      run: async () => {
        jobs.set(ref, await make(s, base({ paymentReference: ref, customerReference: `MAT-LY${i}`, tripDate: tripDay, createdAt: new RealDate(made).toISOString(), amount: 60 + (i % 7) * 10, ...(ret ? { returnJourney: true, returnDate: dayOf(retT), returnTime: "18:00" } : {}) })));
        if (changed) await edit(s, ref, { returnDate: dayOf(rT) });
      },
    });
    if (trip < T) evs.push({ t: trip + 3600e3, run: () => complete(s, jobs.get(ref)!, "outbound", new RealDate(trip + 3600e3).toISOString()) });
    if (ret && rT < T) evs.push({ t: rT + 3600e3, run: () => complete(s, jobs.get(ref)!, "return", new RealDate(rT + 3600e3).toISOString()) });
  }
  evs.sort((a, b) => a.t - b.t);
  for (const e of evs) {
    setNow(e.t);
    await e.run();
  }
}

async function main() {
  resetSeed();
  const s = new MemoryKV();
  if (dataset === "scenarios") await scenarios(s);
  else if (dataset.startsWith("year:")) await year(s, Number(dataset.slice(5)));
  else throw new Error(`unknown dataset ${dataset}`);
  setNow(T);
  const out: Array<{ key: string; value: string; expiration_ttl: number }> = [];
  for (const [key, entry] of s.map) {
    if (entry.expiresAt <= T) continue; // expired by today, exactly as live
    if (/backfilled/i.test(key)) continue;
    out.push({ key, value: entry.v, expiration_ttl: STAGING_TTL });
  }
  writeFileSync(outFile, JSON.stringify(out));
  writeFileSync(`${outFile}.meta.json`, JSON.stringify({ dataset, today, keys: out.length, refs: meta }, null, 1));
  console.log(`${dataset}: ${out.length} keys, ${Object.values(meta).flat().length} bookings, today ${today}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
