/**
 * STAGING ONLY (PR #1196 rehearsal). Asks the two staging Workers the same owner-dashboard questions
 * on the same staging data and compares the answers:
 *   PREV = the code on main (what is live now), NEW = PR #1196.
 * Also works out the expected answer offline from the same seed file with the PR code, so the
 * staging answer can be checked even when the live code fails at the Cloudflare limit.
 *
 *   PREV_URL=... NEW_URL=... OWNER_KEY=... npx tsx scripts/lookup-staging-probe.ts <seed.json> <out.json>
 *
 * Read-only: GET requests only (the edit test is a separate, explicit step).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { handlePaidBookingsListRequest } from "../workers/addresses/src/paid-booking-handlers";
import { MemoryKV, asKV, setNow, RealDate } from "./lookup-staging-lib";

const [seedFile, outFile] = process.argv.slice(2);
const PREV = process.env.PREV_URL!.replace(/\/$/, "");
const NEW = process.env.NEW_URL!.replace(/\/$/, "");
const KEY = process.env.OWNER_KEY!;
const meta = JSON.parse(readFileSync(`${seedFile}.meta.json`, "utf8"));
const today: string = meta.today;
const addDays = (d: string, n: number) => new RealDate(RealDate.parse(`${d}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

const jan1Days = Math.round((RealDate.parse(`${today}T12:00:00Z`) - RealDate.parse(`${today.slice(0, 4)}-01-01T12:00:00Z`)) / 864e5) + 1;
// The exact requests the owner dashboard screens send (src/components and owner-mobile).
const QUERIES: Record<string, string> = {
  "money (Revenue & driver pay)": `mode=upcoming&pastDays=${Math.max(120, jan1Days)}&futureDays=120&limit=400`,
  "pastJobs (first 31 days)": "mode=upcoming&pastDays=31&futureDays=1&limit=250",
  "pastJobs (Load earlier, 120 days)": "mode=upcoming&pastDays=120&futureDays=1&limit=250",
  "home (today and next 120 days)": "mode=upcoming&pastDays=1&futureDays=120&limit=250",
  "bookings list (next 120 days)": "mode=upcoming&pastDays=0&futureDays=120&limit=250",
  "customers (last 400 days)": "mode=recent&days=400&limit=500",
  "customers (next 180 days)": "mode=upcoming&pastDays=0&futureDays=180&limit=250",
  "calendar day (changed return's new date)": "",
  "calendar month grid (42 days)": `mode=range&from=${addDays(today, -20)}&to=${addDays(today, 21)}`,
};
{
  const ref = meta.refs["return-changed-index-missing"]?.[0];
  if (ref) {
    const seed = JSON.parse(readFileSync(seedFile, "utf8")) as Array<{ key: string; value: string }>;
    const rec = JSON.parse(seed.find((r) => r.key === `booking:ref:${ref}`)!.value);
    QUERIES["calendar day (changed return's new date)"] = `mode=range&from=${rec.returnDate}&to=${rec.returnDate}&limit=400`;
  } else delete QUERIES["calendar day (changed return's new date)"];
}
for (const role of ["return-changed-index-missing", "return-changed-index-expired", "historical-completed-tracking-gone", "edit-test"]) {
  const ref = meta.refs[role]?.[0];
  if (ref) QUERIES[`history:${role}`] = `paymentReference=${encodeURIComponent(ref)}`;
}

const KEEP = ["paymentReference", "tripDate", "returnDate", "journeyStatus", "outboundJourneyStatus", "returnJourneyStatus", "allLegsCompleted", "journeyCompletedAt", "outboundCompletedAt", "returnCompletedAt", "status", "paymentStatus", "amount", "amountRefunded"];
type Booking = Record<string, unknown>;
const pick = (b: Booking) => Object.fromEntries(KEEP.map((k) => [k, b[k] ?? null]));
type Answer = { status: number; ms: number; count?: number; error?: string; bookings?: Booking[] };

// The staging helpers replace Date with a test clock, so time requests with performance.now().
const clock = () => Math.round(performance.now());
/** A Cloudflare error page: keep its title and error code, not the HTML. */
const pageError = (text: string) => {
  const title = /<title>([^<]*)<\/title>/i.exec(text)?.[1]?.replace(/\s+/g, " ").trim();
  const code = /Error code:?\s*(\d{3,4})|error-code[^0-9]*(\d{3,4})|Error (\d{4})/i.exec(text);
  return [title, code ? `code ${code[1] ?? code[2] ?? code[3]}` : ""].filter(Boolean).join(" | ") || text.slice(0, 200);
};

async function ask(base: string, q: string): Promise<Answer> {
  const t0 = clock();
  try {
    const r = await fetch(`${base}/paid-bookings?${q}`, { headers: { "X-Owner-Key": KEY }, signal: AbortSignal.timeout(120_000) });
    const text = await r.text();
    const ms = clock() - t0;
    let j: { count?: number; bookings?: Booking[]; error?: string } = {};
    try { j = JSON.parse(text); } catch { return { status: r.status, ms, error: pageError(text) }; }
    return { status: r.status, ms, count: j.count, error: j.error, bookings: (j.bookings ?? []).map(pick) };
  } catch (e) {
    return { status: 0, ms: clock() - t0, error: String(e).slice(0, 300) };
  }
}

async function expected(q: string): Promise<Answer> {
  const s = new MemoryKV();
  for (const { key, value } of JSON.parse(readFileSync(seedFile, "utf8"))) await s.put(key, value);
  setNow(RealDate.now());
  const r = await handlePaidBookingsListRequest(new Request(`https://x/paid-bookings?${q}`, { headers: { "X-Owner-Key": "k" } }), { TRACKING_STORE: asKV(s), OWNER_ACCESS_KEY: "k" } as never, null);
  const j = (await r.json()) as { count?: number; bookings?: Booking[] };
  return { status: r.status, ms: 0, count: j.count, bookings: (j.bookings ?? []).map(pick), };
}

const sortB = (b?: Booking[]) => JSON.stringify([...(b ?? [])].sort((x, y) => String(x.paymentReference).localeCompare(String(y.paymentReference))));
const completedLegs = (b?: Booking[]) => (b ?? []).reduce((n, x) => n + (x.outboundJourneyStatus === "completed" ? 1 : 0) + (x.returnJourneyStatus === "completed" ? 1 : 0), 0);
const completionDates = (b?: Booking[]) => (b ?? []).filter((x) => x.outboundCompletedAt || x.returnCompletedAt).length;

async function main() {
  const report: Record<string, unknown> = { dataset: meta.dataset, today, keys: meta.keys, at: new Date().toISOString() };
  let problems = 0;
  for (const [name, q] of Object.entries(QUERIES)) {
    const prev = await ask(PREV, q);
    const next = await ask(NEW, q);
    const want = await expected(q);
    const prevOk = prev.status === 200 && !prev.error;
    const newOk = next.status === 200 && !next.error;
    const sameAsPrev = prevOk && newOk ? sortB(prev.bookings) === sortB(next.bookings) : null;
    const sameAsExpected = newOk ? sortB(next.bookings) === sortB(want.bookings) : false;
    const verdict = !newOk ? "FAIL: fix did not answer" : prevOk && !sameAsPrev ? "FAIL: fix answered differently from live" : !sameAsExpected ? "CHECK: differs from offline expectation" : prevOk ? "same as live" : "live failed, fix answered correctly";
    if (verdict.startsWith("FAIL")) problems++;
    report[name] = {
      query: q,
      verdict,
      live: { status: prev.status, ms: prev.ms, count: prev.count, error: prev.error, completedLegs: completedLegs(prev.bookings), completionDates: completionDates(prev.bookings) },
      fix: { status: next.status, ms: next.ms, count: next.count, error: next.error, completedLegs: completedLegs(next.bookings), completionDates: completionDates(next.bookings) },
      expected: { count: want.count, completedLegs: completedLegs(want.bookings) },
      ...(name.startsWith("history:") ? { fixBooking: next.bookings?.[0], liveBooking: prev.bookings?.[0] } : {}),
      ...(sameAsExpected || !newOk ? {} : { fixSample: next.bookings?.slice(0, 3), expectedSample: want.bookings?.slice(0, 3) }),
    };
    console.log(`${meta.dataset.padEnd(10)} ${name.padEnd(46)} live ${String(prev.status).padEnd(3)} ${String(prev.count ?? "-").padStart(4)} ${String(prev.ms).padStart(6)}ms | fix ${next.status} ${String(next.count ?? "-").padStart(4)} ${String(next.ms).padStart(6)}ms | ${verdict}${prev.error ? ` | live error: ${prev.error.slice(0, 90)}` : ""}${next.error ? ` | fix error: ${next.error.slice(0, 90)}` : ""}`);
  }
  // Other screens that read the same storage but not the changed code: must answer exactly as live.
  const OTHER: Record<string, string> = {
    "Money page totals (financial summary)": "/paid-bookings/financial-summary",
    "Drivers & tracking: today": `/driver/jobs?scope=date&date=${today}`,
    "Drivers & tracking: upcoming": "/driver/jobs?scope=upcoming&days=60",
    "Drivers & tracking: range": `/driver/jobs?scope=range&from=${addDays(today, -20)}&to=${addDays(today, 21)}`,
  };
  const VOLATILE = /^(generatedAt|serverTime|now|fetchedAt|asOf|updatedAt|cachedAt|trackingWindow|expiresAt|sessionExpiresAt)$/;
  const clean = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(clean).sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)))
      : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !VOLATILE.test(k)).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, clean(x)]))
      : v;
  for (const [name, path] of Object.entries(OTHER)) {
    const get = async (base: string) => {
      const t0 = clock();
      try {
        const r = await fetch(base + path, { headers: { "X-Owner-Key": KEY }, signal: AbortSignal.timeout(120_000) });
        const text = await r.text();
        let body: unknown = text.slice(0, 300);
        try { body = clean(JSON.parse(text)); } catch { /* not JSON */ }
        return { status: r.status, ms: clock() - t0, body };
      } catch (e) {
        return { status: 0, ms: clock() - t0, body: String(e).slice(0, 200) };
      }
    };
    const prev = await get(PREV);
    const next = await get(NEW);
    const same = prev.status === next.status && JSON.stringify(prev.body) === JSON.stringify(next.body);
    const verdict = same ? (prev.status === 200 ? "same as live" : `same as live (both ${prev.status})`) : prev.status !== 200 && next.status === 200 ? "live failed, fix answered" : "FAIL: differs from live";
    if (verdict.startsWith("FAIL")) problems++;
    report[name] = { path, verdict, live: { status: prev.status, ms: prev.ms }, fix: { status: next.status, ms: next.ms }, ...(same ? {} : { liveBody: JSON.stringify(prev.body).slice(0, 1500), fixBody: JSON.stringify(next.body).slice(0, 1500) }) };
    console.log(`${meta.dataset.padEnd(10)} ${name.padEnd(46)} live ${String(prev.status).padEnd(3)} ${String(prev.ms).padStart(6)}ms | fix ${next.status} ${String(next.ms).padStart(6)}ms | ${verdict}`);
  }
  report.problems = problems;
  writeFileSync(outFile, JSON.stringify(report, null, 1));
  if (problems) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
