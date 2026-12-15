/**
 * STAGING ONLY (PR #1198 rehearsal: return journeys after a date change). Builds made-up return
 * bookings with the real Worker code in memory, in matched pairs: one is later changed through the
 * Worker running the live code, its twin through the Worker running PR #1198. Writes a Workers KV
 * bulk-upload file (every key expires after 3 days) and <out>.meta.json (references and dates).
 *
 *   npx tsx scripts/return-staging-seed.ts <out.json> [today=YYYY-MM-DD]
 *
 * Scenarios (dates are worked out from today; "E" is a month end):
 *   A1  owner Edit Booking moves the return over the month end E0 (for 15 Dec: 31 Dec -> 4 Jan)
 *   A2  the same over the following month end E1 (31 Jan -> 4 Feb), when it fits the 60-day search window
 *   B   outbound already completed; the return-leg card in Drivers & tracking moves the return over E0
 *   C   a return leg left on an old date by an earlier edit, payment-reference index gone: calendar view
 *   D   a return leg left on an old date by an earlier edit: the next owner save (time only)
 *   CTRL two bookings nobody touches
 */
import { writeFileSync } from "node:fs";
import { MemoryKV, RealDate, at, base, complete, edit, make, resetSeed, setNow } from "./lookup-staging-lib";

const [outFile = "/tmp/seed-return.json", todayArg] = process.argv.slice(2);
const today =
  todayArg ??
  new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new RealDate());
const T = RealDate.parse(`${today}T12:00:00Z`);
const dayOf = (t: number) => new RealDate(t).toISOString().slice(0, 10);
const add = (d: string, n: number) => dayOf(RealDate.parse(`${d}T12:00:00Z`) + n * 864e5);
const rel = (n: number) => add(today, n);
const monthEnd = (d: string) => {
  const [y, m] = d.split("-").map(Number);
  return new RealDate(RealDate.UTC(y, m, 0, 12)).toISOString().slice(0, 10);
};
const STAGING_TTL = 3 * 86400;

type Case = {
  ref: string;
  via: "live" | "fix" | "none";
  scenario: string;
  outboundDate: string;
  oldReturnDate: string; // where the return leg's driver record sits before the test
  bookingReturnDate: string; // the booking's return date before the test
  newReturnDate: string; // the return date after the test's change (same as bookingReturnDate when only repaired)
  newReturnTime: string;
};
const cases: Case[] = [];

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

async function main() {
  resetSeed();
  const all = new MemoryKV();
  const E0 = monthEnd(rel(6));
  const E1 = monthEnd(add(E0, 1));
  const fitsWindow = (d: string) => RealDate.parse(`${d}T12:00:00Z`) <= T + 58 * 864e5;
  let n = 0;
  const one = async (build: (s: MemoryKV, cref: string) => Promise<void>) => {
    const s = new MemoryKV();
    await build(s, `MAT-RS${++n}`);
    mergeInto(all, s);
  };

  for (const via of ["live", "fix"] as const) {
    const V = via.toUpperCase();
    // A1 / A2: both legs still to come; the owner changes the return date in Edit Booking.
    for (const [name, E] of [["A1", E0], ["A2", E1]] as const) {
      const c: Case = { ref: `STGRET-${name}-${V}`, via, scenario: name, outboundDate: add(E, -4), oldReturnDate: E, bookingReturnDate: E, newReturnDate: add(E, 4), newReturnTime: "16:30" };
      if (!fitsWindow(c.newReturnDate)) { console.log(`${c.ref}: skipped, ${c.newReturnDate} is outside the 60-day search window`); continue; }
      await one(async (s, cref) => {
        at(rel(-3));
        await make(s, base({ paymentReference: c.ref, customerReference: cref, tripDate: c.outboundDate, tripTime: "09:00", returnJourney: true, returnDate: c.oldReturnDate, returnTime: "15:00", pickupLabel: "1 Staging Street, Belfast", dropoffLabel: "Belfast International Airport", amount: 120, originalAmount: 120, amountPaidLabel: "£120.00" }));
      });
      cases.push(c);
    }
    // B: outbound done five days ago; the return is moved from the return-leg card (Drivers & tracking).
    {
      const c: Case = { ref: `STGRET-B-${V}`, via, scenario: "B", outboundDate: rel(-5), oldReturnDate: add(E0, -1), bookingReturnDate: add(E0, -1), newReturnDate: add(E0, 3), newReturnTime: "16:30" };
      await one(async (s, cref) => {
        at(rel(-10));
        const j = await make(s, base({ paymentReference: c.ref, customerReference: cref, tripDate: c.outboundDate, tripTime: "09:00", returnJourney: true, returnDate: c.oldReturnDate, returnTime: "15:00", pickupLabel: "2 Staging Street, Belfast", dropoffLabel: "Dublin Airport", amount: 260, originalAmount: 260, amountPaidLabel: "£260.00" }));
        at(c.outboundDate, "11:00");
        await complete(s, j, "outbound", `${c.outboundDate}T11:00:00Z`);
      });
      cases.push(c);
    }
    // C: return leg left on an old date by an earlier edit (the live behaviour), index gone.
    {
      const o = via === "live" ? 2 : 7;
      const c: Case = { ref: `STGRET-C-${V}`, via, scenario: "C", outboundDate: rel(o), oldReturnDate: rel(o + (via === "live" ? 2 : 1)), bookingReturnDate: rel(o + (via === "live" ? 4 : 2)), newReturnDate: rel(o + (via === "live" ? 4 : 2)), newReturnTime: "15:00" };
      await one(async (s, cref) => {
        at(rel(-6));
        await make(s, base({ paymentReference: c.ref, customerReference: cref, tripDate: c.outboundDate, tripTime: "09:00", returnJourney: true, returnDate: c.oldReturnDate, returnTime: "15:00", pickupLabel: "3 Staging Street, Belfast", dropoffLabel: "Belfast City Airport", amount: 90, originalAmount: 90, amountPaidLabel: "£90.00" }));
        at(rel(-4));
        await edit(s, c.ref, { returnDate: c.bookingReturnDate });
        s.drop(`track:ref:${c.ref}`);
      });
      cases.push(c);
    }
    // D: return leg left on an old date by an earlier edit; index still there. Next owner save: time only.
    {
      const c: Case = { ref: `STGRET-D-${V}`, via, scenario: "D", outboundDate: rel(30), oldReturnDate: rel(32), bookingReturnDate: rel(34), newReturnDate: rel(34), newReturnTime: "15:30" };
      await one(async (s, cref) => {
        at(rel(-6));
        await make(s, base({ paymentReference: c.ref, customerReference: cref, tripDate: c.outboundDate, tripTime: "09:00", returnJourney: true, returnDate: c.oldReturnDate, returnTime: "15:00", pickupLabel: "4 Staging Street, Belfast", dropoffLabel: "Belfast International Airport", amount: 110, originalAmount: 110, amountPaidLabel: "£110.00" }));
        at(rel(-4));
        await edit(s, c.ref, { returnDate: c.bookingReturnDate });
      });
      cases.push(c);
    }
  }
  // Controls: never touched by the test.
  await one(async (s, cref) => {
    at(rel(-3));
    await make(s, base({ paymentReference: "STGRET-CTRL-RETURN", customerReference: cref, tripDate: rel(20), tripTime: "09:00", returnJourney: true, returnDate: rel(24), returnTime: "15:00", pickupLabel: "5 Staging Street, Belfast", dropoffLabel: "Belfast International Airport" }));
  });
  cases.push({ ref: "STGRET-CTRL-RETURN", via: "none", scenario: "CTRL", outboundDate: rel(20), oldReturnDate: rel(24), bookingReturnDate: rel(24), newReturnDate: rel(24), newReturnTime: "15:00" });
  await one(async (s, cref) => {
    at(rel(-3));
    await make(s, base({ paymentReference: "STGRET-CTRL-ONEWAY", customerReference: cref, tripDate: rel(26), tripTime: "09:00", pickupLabel: "6 Staging Street, Belfast", dropoffLabel: "Belfast City Airport" }));
  });

  // The calendar-view case must be the only booking on its own return day, so each Worker's calendar
  // request reads that one booking and nothing else decides what its rebuilt index holds.
  for (const c of cases.filter((x) => x.scenario === "C")) {
    const clash = cases.filter((x) => x !== c && [x.outboundDate, x.oldReturnDate, x.bookingReturnDate, x.newReturnDate].includes(c.newReturnDate));
    if (clash.length) throw new Error(`${c.ref}: its return day ${c.newReturnDate} is also used by ${clash.map((x) => x.ref).join(", ")}`);
  }
  for (const c of cases.filter((x) => x.via !== "none")) {
    if (c.scenario !== "C" && c.scenario !== "D" && c.oldReturnDate.slice(0, 7) === c.newReturnDate.slice(0, 7)) throw new Error(`${c.ref}: ${c.oldReturnDate} -> ${c.newReturnDate} does not cross a month end`);
  }

  setNow(T);
  const out: Array<{ key: string; value: string; expiration_ttl: number }> = [];
  for (const [key, entry] of all.map) {
    if (entry.expiresAt <= T) continue;
    if (/backfilled/i.test(key)) continue;
    out.push({ key, value: entry.v, expiration_ttl: STAGING_TTL });
  }
  writeFileSync(outFile, JSON.stringify(out));
  writeFileSync(`${outFile}.meta.json`, JSON.stringify({ dataset: "return", today, monthEnds: [E0, E1], keys: out.length, cases }, null, 1));
  console.log(`return scenarios: ${out.length} keys, ${cases.length + 1} bookings, today ${today}, month ends ${E0} and ${E1}`);
  for (const c of cases) console.log(`  ${c.ref.padEnd(20)} outbound ${c.outboundDate}  return leg filed ${c.oldReturnDate}  booking return ${c.bookingReturnDate} -> ${c.newReturnDate} ${c.newReturnTime}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
