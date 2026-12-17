/**
 * Return journeys after a date change (separate draft fix, not part of PR #1196).
 *
 * Runs the real Worker handlers on an in-memory store with real expiry times:
 *  1. Owner edit moves the return leg's tracking record to the new return date (it used to stay).
 *  2. Saving a booking repairs a return leg left on an old date by an earlier edit.
 *  3. A return leg that has started or finished is never moved; the owner is told.
 *  4. Only what changed is copied: a hand-adjusted return pickup survives an unrelated edit.
 *  5. Customer address changes reach the return leg (it runs the other way).
 *  6. Drivers & tracking: editing a return-leg card updates the booking's RETURN date only;
 *     the outbound journey, its addresses and the outbound leg are untouched. Outbound edits as before.
 *  7. Calendar view finds a return leg still filed under an old date once its index has expired, and
 *     the index it rebuilds lists both legs (it used to list the outbound only, hiding the return leg
 *     from the Money page, Past jobs and booking history until the index expired again).
 *  8. One-way bookings and bookings without a return record are left alone.
 *  9. A return moved across a month end (31 Dec to 4 Jan, outbound already completed; and 31 Jan to
 *     4 Feb from Edit Booking): the old day clears, the new day lists the return once, the calendar,
 *     Money page, Past jobs and booking history agree, and the outbound journey is untouched.
 * 10. Google Calendar diary (stubbed Google API): a return-leg card edit moves the return's entry and
 *     never the outbound's; with one entry for the whole booking nothing is moved; Edit Booking moves
 *     the return's entry and leaves the outbound's on its own date.
 * 11. No booking's payment fields change (asserted inside 1, 6 and 9).
 * Run: npx tsx scripts/check-return-leg-sync.ts
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { handlePaidBookingEditRequest } from "../workers/addresses/src/paid-booking-edit-handlers";
import { handleDriverUpdateBookingRequest } from "../workers/addresses/src/driver-booking-handlers";
import { handlePaidBookingsListRequest } from "../workers/addresses/src/paid-booking-handlers";
import { getPaidBookingRecord, savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import * as tracking from "../workers/addresses/src/tracking-store";
import { syncReturnLegTrackingJob } from "../workers/addresses/src/return-leg-sync";
import type { PaidBookingRecord } from "../shared/paid-booking-record";
import type { TrackingJobRecord } from "../shared/tracking";

// ---------- clock, ids, store ----------
const RealDate = Date;
let now = RealDate.parse("2026-11-01T12:00:00Z");
class FakeDate extends RealDate {
  constructor(...a: unknown[]) {
    if (a.length === 0) super(now);
    else super(...(a as [string]));
  }
  static now() {
    return now;
  }
}
globalThis.Date = FakeDate as unknown as DateConstructor;
const at = (d: string, t = "12:00") => { now = RealDate.parse(`${d}T${t}:00Z`); };
globalThis.fetch = (async () => new Response("{}", { status: 503 })) as typeof fetch;
let seed = 7;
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

class MemoryKV {
  map = new Map<string, { v: string; x: number }>();
  private alive(k: string) {
    const e = this.map.get(k);
    if (e && e.x <= now) { this.map.delete(k); return undefined; }
    return e;
  }
  async get(k: string, t?: unknown) {
    if (/backfilled/i.test(k)) return "done";
    const e = this.alive(k);
    if (!e) return null;
    return t === "json" || (t as { type?: string })?.type === "json" ? JSON.parse(e.v) : e.v;
  }
  async put(k: string, v: string, o?: { expirationTtl?: number }) { this.map.set(k, { v: String(v), x: o?.expirationTtl ? now + o.expirationTtl * 1000 : Infinity }); }
  async delete(k: string) { this.map.delete(k); }
  async list(o: { prefix?: string } = {}) { return { keys: [...this.map.keys()].filter((k) => k.startsWith(o.prefix ?? "") && this.alive(k)).map((name) => ({ name })), list_complete: true, cursor: "" }; }
  drop(k: string) { this.map.delete(k); }
}
const kv = (s: MemoryKV) => s as unknown as KVNamespace;
const env = (s: MemoryKV) => ({ TRACKING_STORE: kv(s), OWNER_ACCESS_KEY: "k" }) as never;
const ownerReq = (path: string, body: unknown) => new Request(`https://x${path}`, { method: "POST", headers: { "X-Owner-Key": "k", "content-type": "application/json" }, body: JSON.stringify(body) });

function booking(o: Partial<PaidBookingRecord> = {}): PaidBookingRecord {
  return {
    paymentReference: "pi_r1", customerReference: "MAT-R001", createdAt: new Date().toISOString(), status: "confirmed",
    paymentStatus: "paid", paymentMethod: "FULL_ONLINE", amount: 180, originalAmount: 180, amountPaidLabel: "£180.00",
    customerName: "Test Customer", customerEmail: "t@example.com", mobileNumber: "07000000000",
    pickupLabel: "12 Home Road, Lisburn", dropoffLabel: "Belfast International Airport", tripLabel: "Airport",
    tripDate: "2026-12-01", tripTime: "06:00", returnJourney: true, returnDate: "2026-12-08", returnTime: "18:30",
    returnFlightNumber: "EZY123", calendarEventIds: [], ...o,
  } as unknown as PaidBookingRecord;
}
async function make(s: MemoryKV, b: PaidBookingRecord) {
  await savePaidBookingRecord(kv(s), b);
  const out = (await tracking.createTrackingJobFromBooking(kv(s), b as never, b.paymentReference))!;
  await savePaidBookingRecord(kv(s), { ...(await getPaidBookingRecord(kv(s), b.paymentReference))!, trackingToken: out.token });
  return out;
}
const legs = async (s: MemoryKV, ref = "pi_r1") => {
  const jobs = await tracking.findTrackingJobsByPaymentReference(kv(s), ref);
  return { out: jobs.find((j) => j.journeyLeg === "outbound")!, ret: jobs.find((j) => j.journeyLeg === "return")! };
};
const onDay = async (s: MemoryKV, day: string) => (await tracking.listTrackingJobsForDate(kv(s), day)).map((j) => `${j.paymentReference}:${j.journeyLeg}`);
const money = (b: PaidBookingRecord | null) => b && JSON.stringify([b.status, b.paymentStatus, b.amount, b.originalAmount, b.amountPaidLabel, b.amountRefunded]);
async function ownerEdit(s: MemoryKV, body: Record<string, unknown>) {
  const r = await handlePaidBookingEditRequest(ownerReq("/paid-bookings/edit", { paymentReference: "pi_r1", ...body }), env(s), null);
  const j = (await r.json()) as { warnings?: string[]; error?: string };
  assert.equal(r.status, 200, `owner edit answered ${r.status} ${j.error ?? ""}`);
  return j;
}

let failures = 0;
async function check(name: string, fn: () => Promise<void>) {
  try { await fn(); console.log(`OK    ${name}`); } catch (e) { failures++; console.log(`FAIL  ${name}\n      ${(e as Error).message.split("\n").join("\n      ")}`); }
}

async function main() {
  await check("1. owner edit moves the return leg to the new return date", async () => {
    const s = new MemoryKV(); at("2026-11-20");
    await make(s, booking());
    const before = await getPaidBookingRecord(kv(s), "pi_r1");
    await ownerEdit(s, { returnDate: "2026-12-10", returnTime: "20:15" });
    const { out, ret } = await legs(s);
    assert.equal(ret.tripDate, "2026-12-10"); assert.equal(ret.tripTime, "20:15"); assert.equal(ret.pickupAt, "2026-12-10T20:15");
    assert.equal(out.tripDate, "2026-12-01", "outbound untouched");
    assert.deepEqual(await onDay(s, "2026-12-10"), ["pi_r1:return"], "Drivers & tracking shows it on the new day");
    assert.deepEqual(await onDay(s, "2026-12-08"), [], "and no longer on the old day");
    assert.equal(money(await getPaidBookingRecord(kv(s), "pi_r1")), money(before), "payment fields unchanged");
  });

  await check("2. saving the booking repairs a return leg left on an old date by an earlier edit", async () => {
    const s = new MemoryKV(); at("2026-11-20");
    await make(s, booking());
    // What live did before this fix: booking moved, return leg left on 8 Dec.
    const rec = (await getPaidBookingRecord(kv(s), "pi_r1"))!;
    await savePaidBookingRecord(kv(s), { ...rec, returnDate: "2026-12-11" }, { previousReturnDate: rec.returnDate });
    assert.equal((await legs(s)).ret.tripDate, "2026-12-08");
    await ownerEdit(s, { customerName: "Test Customer-Smith" });
    const { ret } = await legs(s);
    assert.equal(ret.tripDate, "2026-12-11", "repaired onto the booking's return date");
    assert.equal(ret.customerName, "Test Customer-Smith");
  });

  await check("3. a return leg that has started or finished is never moved; the owner is told", async () => {
    for (const status of ["completed", "tracking", "arrived_pickup"] as const) {
      const s = new MemoryKV(); at("2026-11-20");
      await make(s, booking());
      const { ret } = await legs(s);
      await tracking.saveTrackingJob(kv(s), { ...ret, journeyStatus: status, ...(status === "completed" ? { journeyCompletedAt: "2026-12-08T19:30:00Z" } : {}) } as TrackingJobRecord);
      const j = await ownerEdit(s, { returnDate: "2026-12-12" });
      const after = (await legs(s)).ret;
      assert.equal(after.tripDate, "2026-12-08", `${status} leg moved`);
      assert.equal(after.journeyStatus, status);
      assert.ok(j.warnings?.some((w) => w.includes("Return journey")), `${status}: no warning for the owner`);
    }
    const s = new MemoryKV(); at("2026-11-20");
    await make(s, booking());
    const { ret } = await legs(s);
    await tracking.saveTrackingJob(kv(s), { ...ret, refundedAt: "2026-11-25T10:00:00Z" } as TrackingJobRecord);
    await ownerEdit(s, { returnDate: "2026-12-12" });
    assert.equal((await legs(s)).ret.tripDate, "2026-12-08", "refunded leg moved");
  });

  await check("4. only what changed is copied: a hand-adjusted return pickup survives an unrelated edit", async () => {
    const s = new MemoryKV(); at("2026-11-20");
    await make(s, booking());
    const { ret } = await legs(s);
    await tracking.saveTrackingJob(kv(s), { ...ret, pickupLabel: "BFS Arrivals, Car Park 2 (driver's note)" } as TrackingJobRecord);
    await ownerEdit(s, { returnTime: "19:00", customerEmail: "new@example.com" });
    let r = (await legs(s)).ret;
    assert.equal(r.pickupLabel, "BFS Arrivals, Car Park 2 (driver's note)", "hand-adjusted pickup overwritten");
    assert.equal(r.tripTime, "19:00"); assert.equal(r.customerEmail, "new@example.com");
    await ownerEdit(s, { dropoffLabel: "George Best Belfast City Airport", returnFlightNumber: "BA1415" });
    r = (await legs(s)).ret;
    assert.equal(r.pickupLabel, "George Best Belfast City Airport", "changed drop-off not copied to the return pickup");
    assert.equal(r.flightNumber, "BA1415");
    assert.equal(r.dropoffLabel, "12 Home Road, Lisburn");
  });

  await check("5. customer address changes reach the return leg (it runs the other way)", async () => {
    const s = new MemoryKV(); at("2026-11-20");
    await make(s, booking());
    const before = (await getPaidBookingRecord(kv(s), "pi_r1"))!;
    const after = { ...before, pickupLabel: "4 New Street, Lisburn" };
    const r = await syncReturnLegTrackingJob(kv(s), before, after, (await legs(s)).out);
    assert.equal(r.status, "updated");
    const { ret } = await legs(s);
    assert.equal(ret.dropoffLabel, "4 New Street, Lisburn"); assert.equal(ret.pickupLabel, "Belfast International Airport");
  });

  await check("6. Drivers & tracking: a return-leg edit changes the booking's return journey only", async () => {
    const s = new MemoryKV(); at("2026-11-20");
    await make(s, booking());
    const before = (await getPaidBookingRecord(kv(s), "pi_r1"))!;
    const { ret, out } = await legs(s);
    const r = await handleDriverUpdateBookingRequest(ownerReq("/driver/bookings/update", { token: ret.token, tripDate: "2026-12-09", tripTime: "07:45", pickupLabel: "BFS Arrivals, Car Park 2" }), env(s), null);
    assert.equal(r.status, 200, `answered ${r.status}`);
    const b = (await getPaidBookingRecord(kv(s), "pi_r1"))!;
    assert.equal(b.returnDate, "2026-12-09"); assert.equal(b.returnTime, "07:45");
    assert.equal(b.tripDate, "2026-12-01", "outbound date overwritten by the return leg");
    assert.equal(b.tripTime, "06:00", "outbound time overwritten by the return leg");
    assert.equal(b.pickupLabel, before.pickupLabel, "outbound pickup overwritten by the return leg");
    assert.equal(b.dropoffLabel, before.dropoffLabel, "outbound drop-off overwritten by the return leg");
    const o = (await tracking.getTrackingJob(kv(s), out.token))!;
    assert.equal(o.tripDate, "2026-12-01"); assert.equal(o.pickupLabel, before.pickupLabel);
    assert.equal(money(b), money(before), "payment fields unchanged");
    // Outbound card: exactly as before.
    const r2 = await handleDriverUpdateBookingRequest(ownerReq("/driver/bookings/update", { token: out.token, tripDate: "2026-12-02", tripTime: "05:30" }), env(s), null);
    assert.equal(r2.status, 200);
    const b2 = (await getPaidBookingRecord(kv(s), "pi_r1"))!;
    assert.equal(b2.tripDate, "2026-12-02"); assert.equal(b2.tripTime, "05:30"); assert.equal(b2.returnDate, "2026-12-09");
  });

  await check("7. calendar view finds a return leg still filed under an old date after its index expired", async () => {
    const s = new MemoryKV(); at("2026-11-10");
    await make(s, booking({ tripDate: "2026-11-20", returnDate: "2026-11-28", returnTime: "10:00" }));
    // Live behaviour before this fix: the return date was changed, the leg stayed on 28 Nov.
    const rec = (await getPaidBookingRecord(kv(s), "pi_r1"))!;
    await savePaidBookingRecord(kv(s), { ...rec, returnDate: "2026-12-05" }, { previousReturnDate: rec.returnDate });
    const { out, ret } = await legs(s);
    at("2026-11-20"); await tracking.saveTrackingJob(kv(s), { ...out, journeyStatus: "completed", journeyCompletedAt: "2026-11-20T12:00:00Z" } as TrackingJobRecord);
    at("2026-12-05"); await tracking.saveTrackingJob(kv(s), { ...ret, journeyStatus: "completed", journeyCompletedAt: "2026-12-05T12:00:00Z" } as TrackingJobRecord);
    s.drop("track:ref:pi_r1");
    at("2026-12-15");
    const r = await handlePaidBookingsListRequest(new Request("https://x/paid-bookings?mode=range&from=2026-12-05&to=2026-12-05", { headers: { "X-Owner-Key": "k" } }), env(s), null);
    const j = (await r.json()) as { bookings: Array<Record<string, unknown>> };
    const b = j.bookings.find((x) => x.paymentReference === "pi_r1");
    assert.ok(b, "booking listed");
    assert.equal(b.returnJourneyStatus, "completed", "calendar lost the return leg's status");
    assert.equal(b.outboundJourneyStatus, "completed");
    // Knock-on: the calendar rebuilt the missing index. It must list both legs, or every later
    // lookup (Money page, Past jobs, booking history) would see the outbound only for 45 days.
    const m = await handlePaidBookingsListRequest(new Request("https://x/paid-bookings?mode=upcoming&pastDays=349&futureDays=120&limit=400", { headers: { "X-Owner-Key": "k" } }), env(s), null);
    const mb = ((await m.json()) as { bookings: Array<Record<string, unknown>> }).bookings.find((x) => x.paymentReference === "pi_r1");
    assert.equal(mb?.returnJourneyStatus, "completed", "after the calendar view, the Money page lost the return leg");
    const h = await handlePaidBookingsListRequest(new Request("https://x/paid-bookings?paymentReference=pi_r1", { headers: { "X-Owner-Key": "k" } }), env(s), null);
    const hb = ((await h.json()) as { bookings: Array<Record<string, unknown>> }).bookings[0];
    assert.equal(hb?.returnJourneyStatus, "completed", "after the calendar view, the booking history lost the return leg");
  });

  await check("8. one-way bookings and bookings without a return record are left alone", async () => {
    const s = new MemoryKV(); at("2026-11-20");
    await make(s, booking({ returnJourney: false, returnDate: undefined, returnTime: undefined }));
    const before = [...s.map.keys()].sort().join();
    const b = (await getPaidBookingRecord(kv(s), "pi_r1"))!;
    assert.equal((await syncReturnLegTrackingJob(kv(s), b, b, null)).status, "skipped");
    assert.equal([...s.map.keys()].sort().join(), before, "store changed");
    const s2 = new MemoryKV(); at("2026-11-20");
    await savePaidBookingRecord(kv(s2), booking());
    const b2 = (await getPaidBookingRecord(kv(s2), "pi_r1"))!;
    const r = await syncReturnLegTrackingJob(kv(s2), b2, b2, null);
    assert.equal(r.status, "skipped");
  });

  await check("9. a return moved across a month end: old day clears, new day once, every screen agrees, outbound untouched", async () => {
    // Outbound travelled on 10 Dec; the return was booked for 31 Dec and is moved to 4 Jan. With the
    // outbound completed, Edit Booking is closed, so the owner moves it from the return-leg card.
    const s = new MemoryKV(); at("2026-12-01");
    const out0 = await make(s, booking({ tripDate: "2026-12-10", returnDate: "2026-12-31" }));
    at("2026-12-10");
    await tracking.saveTrackingJob(kv(s), { ...(await legs(s)).out, journeyStatus: "completed", journeyCompletedAt: "2026-12-10T07:10:00Z" } as TrackingJobRecord);
    await savePaidBookingRecord(kv(s), { ...(await getPaidBookingRecord(kv(s), "pi_r1"))!, outboundCompletedAt: "2026-12-10T07:10:00Z" });
    at("2026-12-15");
    const before = (await getPaidBookingRecord(kv(s), "pi_r1"))!;
    const outBefore = JSON.stringify(await tracking.getTrackingJob(kv(s), out0.token));
    const { ret } = await legs(s);
    const r = await handleDriverUpdateBookingRequest(ownerReq("/driver/bookings/update", { token: ret.token, tripDate: "2027-01-04", tripTime: "16:30" }), env(s), null);
    assert.equal(r.status, 200, `answered ${r.status}`);
    assert.deepEqual(await onDay(s, "2026-12-31"), [], "the old day (31 Dec) still lists the return");
    assert.deepEqual(await onDay(s, "2027-01-04"), ["pi_r1:return"], "the new day (4 Jan) must list the return exactly once");
    assert.equal(JSON.stringify(await tracking.getTrackingJob(kv(s), out0.token)), outBefore, "outbound leg's record changed");
    const b = (await getPaidBookingRecord(kv(s), "pi_r1"))!;
    assert.equal(b.tripDate, "2026-12-10", "outbound date overwritten"); assert.equal(b.returnDate, "2027-01-04"); assert.equal(b.returnTime, "16:30");
    assert.equal(b.outboundCompletedAt, "2026-12-10T07:10:00Z", "outbound completion time changed");
    assert.equal(money(b), money(before), "payment fields unchanged");
    const list = async (q: string) => {
      const res = await handlePaidBookingsListRequest(new Request(`https://x/paid-bookings?${q}`, { headers: { "X-Owner-Key": "k" } }), env(s), null);
      return ((await res.json()) as { bookings: Array<Record<string, unknown>> }).bookings.filter((x) => x.paymentReference === "pi_r1");
    };
    const view = (x?: Record<string, unknown>) => x && JSON.stringify([x.tripDate, x.returnDate, x.returnTime, x.outboundJourneyStatus, x.returnJourneyStatus, x.outboundCompletedAt, x.returnTrackingToken, x.amount]);
    const moneyPage = await list("mode=upcoming&pastDays=349&futureDays=120&limit=400");
    const pastJobs = await list("mode=upcoming&pastDays=31&futureDays=1&limit=250");
    const history = await list("paymentReference=pi_r1");
    const calendarNew = await list("mode=range&from=2027-01-04&to=2027-01-04");
    assert.equal((await list("mode=range&from=2026-12-31&to=2026-12-31")).length, 0, "calendar still shows the booking on 31 Dec");
    assert.equal(calendarNew.length, 1, "calendar must show the booking once on 4 Jan");
    assert.equal(moneyPage.length, 1, "Money page"); assert.equal(pastJobs.length, 1, "Past jobs");
    for (const [name, x] of [["Past jobs", pastJobs[0]], ["calendar", calendarNew[0]], ["booking history", history[0]]] as const) assert.equal(view(x), view(moneyPage[0]), `${name} disagrees with the Money page`);
    assert.equal(moneyPage[0].outboundJourneyStatus, "completed"); assert.equal(moneyPage[0].returnTrackingToken, ret.token, "return leg missing");
    // A month end inside the year, from Edit Booking (both journeys still to come).
    const s2 = new MemoryKV(); at("2027-01-10");
    await make(s2, booking({ tripDate: "2027-01-27", returnDate: "2027-01-31" }));
    await ownerEdit(s2, { returnDate: "2027-02-04", returnTime: "16:30" });
    assert.deepEqual(await onDay(s2, "2027-01-31"), [], "the old day (31 Jan) still lists the return");
    assert.deepEqual(await onDay(s2, "2027-02-04"), ["pi_r1:return"], "the new day (4 Feb) must list the return exactly once");
    assert.deepEqual(await onDay(s2, "2027-01-27"), ["pi_r1:outbound"], "outbound day changed");
  });

  await check("10. Google Calendar diary: a return-leg card moves the return's entry only; Edit Booking likewise", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const serviceAccount = JSON.stringify({ client_email: "calendar@test.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(), token_uri: "https://oauth2.googleapis.com/token" });
    const calEnv = (s: MemoryKV) => ({ TRACKING_STORE: kv(s), OWNER_ACCESS_KEY: "k", GOOGLE_CALENDAR_SERVICE_ACCOUNT_JSON: serviceAccount, GOOGLE_CALENDAR_ID: "owner@example.com" }) as never;
    const starts = new Map<string, string>(); // diary entry id -> start
    let moved: string[] = [];
    const plainFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url.startsWith("https://oauth2.googleapis.com/token")) return Response.json({ access_token: "ya29.test", expires_in: 3600 });
      const m = /\/calendars\/[^/]+\/events\/([^/?]+)/.exec(url);
      if (!m) return new Response("{}", { status: 503 });
      const id = decodeURIComponent(m[1]);
      if (!starts.has(id)) return new Response("not found", { status: 404 });
      if ((init.method ?? "GET").toUpperCase() !== "PATCH") return Response.json({ id, status: "confirmed", description: "" });
      const start = (JSON.parse(String(init.body)) as { start: { dateTime: string } }).start.dateTime;
      if (start !== starts.get(id)) moved.push(id);
      starts.set(id, start);
      return Response.json({ id });
    }) as typeof fetch;
    try {
      // (a) Outbound and return each have a diary entry: the return-leg card moves the return's only.
      const s = new MemoryKV(); at("2026-12-01");
      await make(s, booking({ tripDate: "2026-12-10", returnDate: "2026-12-31", calendarEventIds: ["evt_out", "evt_ret"] }));
      starts.set("evt_out", "2026-12-10T06:00:00"); starts.set("evt_ret", "2026-12-31T18:30:00");
      const r = await handleDriverUpdateBookingRequest(ownerReq("/driver/bookings/update", { token: (await legs(s)).ret.token, tripDate: "2027-01-04", tripTime: "16:30" }), calEnv(s), null);
      assert.equal(r.status, 200, `answered ${r.status}`);
      assert.deepEqual(moved, ["evt_ret"], "only the return's diary entry may move");
      assert.equal(starts.get("evt_ret"), "2027-01-04T16:30:00", "return's diary entry not on the new date");
      assert.equal(starts.get("evt_out"), "2026-12-10T06:00:00", "outbound's diary entry moved");
      // (b) One diary entry for the whole booking: a return-leg card edit moves nothing.
      const s2 = new MemoryKV(); at("2026-12-01"); moved = [];
      await make(s2, booking({ tripDate: "2026-12-10", returnDate: "2026-12-31", calendarEventIds: ["evt_only"] }));
      starts.set("evt_only", "2026-12-10T06:00:00");
      const r2 = await handleDriverUpdateBookingRequest(ownerReq("/driver/bookings/update", { token: (await legs(s2)).ret.token, tripDate: "2027-01-04", tripTime: "16:30" }), calEnv(s2), null);
      assert.equal(r2.status, 200, `answered ${r2.status}`);
      assert.deepEqual(moved, [], "the booking's only diary entry (the outbound's) was moved to the return time");
      assert.equal((await getPaidBookingRecord(kv(s2), "pi_r1"))!.returnDate, "2027-01-04");
      // (c) Edit Booking: the return's entry moves to the new return date; the outbound's stays put.
      const s3 = new MemoryKV(); at("2027-01-10"); moved = [];
      await make(s3, booking({ tripDate: "2027-01-27", returnDate: "2027-01-31", calendarEventIds: ["evt_out3", "evt_ret3"] }));
      starts.set("evt_out3", "2027-01-27T06:00:00"); starts.set("evt_ret3", "2027-01-31T18:30:00");
      const r3 = await handlePaidBookingEditRequest(ownerReq("/paid-bookings/edit", { paymentReference: "pi_r1", returnDate: "2027-02-04", returnTime: "16:30" }), calEnv(s3), null);
      assert.equal(r3.status, 200, `answered ${r3.status}`);
      assert.deepEqual(moved, ["evt_ret3"], "only the return's diary entry may move");
      assert.equal(starts.get("evt_ret3"), "2027-02-04T16:30:00"); assert.equal(starts.get("evt_out3"), "2027-01-27T06:00:00");
      assert.deepEqual(await onDay(s3, "2027-02-04"), ["pi_r1:return"], "driver record and diary entry must be on the same day");
    } finally {
      globalThis.fetch = plainFetch;
    }
  });

  if (failures) { console.log(`\n${failures} check(s) FAILED`); process.exit(1); }
  console.log("\nAll return-leg checks passed.");
}
main().catch((e) => { console.error(e); process.exit(1); });
