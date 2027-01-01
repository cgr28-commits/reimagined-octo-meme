/**
 * One lock per journey (#1411, #1464). The real handlers on in-memory storage and the real driver database schema, with
 * competing routes interleaved at the worst moments. Fictional people only; every outside call is refused.
 * Run: npm run test:safe -- scripts/check-journey-authority.ts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fictionalCustomer } from "./fixtures/fictional-customers";
import { handleDriverAcceptConfirmRequest, handleBookingJobAssignDriverRequest } from "../workers/addresses/src/booking-job-handlers";
import { getBookingJob, saveBookingJob } from "../workers/addresses/src/booking-job-store";
import { DRIVER_ACCOUNT_SESSION_HEADER, hashToken, type D1Like, type D1PreparedLike } from "../workers/addresses/src/driver-accounts";
import { handleDriverAssignmentResponseRequest, handleDriverAssignRequest, handleDriverDeassignRequest } from "../workers/addresses/src/driver-assignment-handlers";
import { buildDriverJobsDeps } from "../workers/addresses/src/driver-jobs-wiring";
import { handleDriverJobsRequest, runDriverJobsMaintenance } from "../workers/addresses/src/driver-jobs";
import { DRIVER_PAY_INDEX_KEY, driverPayJourneyKey } from "../workers/addresses/shared/driver-pay-ledger";
import { syncDurableDriverPayFromTracking } from "../workers/addresses/src/driver-pay-sync";
import { getDurableDriverPay } from "../workers/addresses/src/driver-pay-store";
import { handleCorrectDriverPaidRequest, handleRecordDriverPaidRequest } from "../workers/addresses/src/driver-pay-handlers";
import { driverDetailsStillCurrent, driverStatusStillCurrent } from "../workers/addresses/src/journey-email-centre";
import { handleJourneySessionRequest, handleJourneyTransitionRequest } from "../workers/addresses/src/journey-handlers";
import { handleDriverLocationRequest, handleDriverSharingRequest } from "../workers/addresses/src/tracking-handlers";
import { createDriverPortalLink, exchangeDriverPortalLink } from "../workers/addresses/src/driver-portal-session";
import { authorityMode, authorityReport, claimJourney, NOBODY, noticeOnce, readHolder } from "../workers/addresses/src/journey-authority";
import { jobAsHeld, jobsAsHeld, driverPayments, keepLockTidy, paidJourney, recordPayment, unconfirmedUpdates } from "../workers/addresses/src/journey-authority-records";
import { savePaidBookingRecord } from "../workers/addresses/src/paid-booking-store";
import { createTrackingJobFromBooking, findTrackingJobsByPaymentReference, getTrackingJob, saveTrackingJob } from "../workers/addresses/src/tracking-store";

let passed = 0;
const ok = (name: string) => { passed++; console.log(`OK  ${name}`); };
let outside: string[] = [];
globalThis.fetch = (async (_: unknown, init?: RequestInit) => { outside.push(String(init?.body ?? "")); return Response.json({ id: "fictional-email", success: "true" }); }) as typeof fetch;
const quiet = console.error;
console.error = (...a: unknown[]) => { if (!/^journey /.test(String(a[0]))) quiet(...a); };
console.warn = () => undefined;

// ── stores ──────────────────────────────────────────────────────────────────────────────────────
const rows = new Map<string, string>();
/** Runs once, when this key is next written: another route finishing in the middle of a save. */
let duringPut: { match: string; run: () => Promise<void> } | null = null;
let failGet = false;
let duringGet: { match: string; run: () => Promise<void> } | null = null;
let failPut: ((key: string) => boolean) | null = null;
const kv = {
  get: async (key: string, type?: string | { type?: string }) => {
    if (failGet) throw new Error("storage down");
    if (duringGet && key.includes(duringGet.match)) { const g = duringGet; duringGet = null; await g.run(); }
    const value = rows.get(key) ?? null;
    return value !== null && (type === "json" || (type as { type?: string })?.type === "json") ? JSON.parse(value) : value;
  },
  put: async (key: string, value: string) => { if (failPut?.(key)) throw new Error("storage down"); const d = duringPut; if (d && key.endsWith(d.match)) { duringPut = null; await d.run(); } rows.set(key, String(value)); },
  delete: async (key: string) => void rows.delete(key),
  list: async ({ prefix = "" }: { prefix?: string } = {}) => ({ keys: [...rows.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
} as unknown as KVNamespace;

const sqlite = new DatabaseSync(":memory:");
const files = readdirSync("workers/addresses/migrations/driver-db").sort();
for (const file of files) sqlite.exec(readFileSync(`workers/addresses/migrations/driver-db/${file}`, "utf8"));
/** Runs once, just before the next batch: another route getting in first. */
let beforeBatch: (() => Promise<void>) | null = null;
let down = false;
let loseReply = false;
let afterLost: (() => void) | null = null;
type Made = D1PreparedLike & { _run(): unknown };
const make = (sql: string, values: unknown[] = []): Made => {
  const up = <T>(f: () => T) => { if (down) throw new Error("D1 is down"); return f(); };
  return {
    bind: (...v: unknown[]) => make(sql, v),
    first: async <T>() => up(() => (sqlite.prepare(sql).get(...(values as never[])) as T) ?? null),
    all: async <T>() => up(() => ({ results: sqlite.prepare(sql).all(...(values as never[])) as T[] })),
    run: async () => up(() => sqlite.prepare(sql).run(...(values as never[]))),
    _run: () => sqlite.prepare(sql).run(...(values as never[])),
  } as Made;
};
const db: D1Like = {
  prepare: (sql) => make(sql),
  batch: async (statements) => {
    const first = beforeBatch;
    beforeBatch = null;
    if (first) await first();
    if (down) throw new Error("D1 is down");
    sqlite.exec("SAVEPOINT batch");
    try {
      const out = statements.map((s) => (s as Made)._run());
      sqlite.exec("RELEASE batch");
      if (loseReply) { loseReply = false; afterLost?.(); afterLost = null; throw new Error("network lost"); }
      return out;
    } catch (error) {
      if (!/network lost/.test(String(error))) sqlite.exec("ROLLBACK TO batch; RELEASE batch");
      throw error;
    }
  },
};
const env = { TRACKING_STORE: kv, DRIVER_DB: db, JOURNEY_AUTHORITY: "enforce", JOURNEY_AUTHORITY_PERMANENT: "1", PROMO_HASH_SECRET: "an-invented-test-secret", OWNER_ACCESS_KEY: "test-owner", DRIVER_ACCESS_KEY: "test-driver", RESEND_API_KEY: "re_test_invented" };
const off = { ...env, JOURNEY_AUTHORITY: undefined, JOURNEY_AUTHORITY_PERMANENT: undefined, DRIVER_DB: undefined };
const MARK = "journey-authority:enforced-since";
/** Before the lock has ever been enforced: nothing in the store or the database says so. */
async function never(f: () => Promise<void>) {
  const mark = rows.get(MARK);
  rows.delete(MARK);
  const was = sqlite.prepare("SELECT booking_reference AS r, leg FROM journey_holders WHERE enforced = 1").all() as Array<{ r: string; leg: string }>;
  sqlite.exec("UPDATE journey_holders SET enforced = 0");
  try { await f(); } finally {
    for (const w of was) sqlite.prepare("UPDATE journey_holders SET enforced = 1 WHERE booking_reference = ? AND leg = ?").run(w.r, w.leg);
    if (mark) rows.set(MARK, mark);
  }
}
const record = { ...env, JOURNEY_AUTHORITY: "record" };
const unset = { ...env, JOURNEY_AUTHORITY: undefined };
const guarded = { ...env, JOURNEY_AUTHORITY: "guarded" };
/** Before the permanent setting is ever deployed. */
const watching = { ...record, JOURNEY_AUTHORITY_PERMANENT: undefined };
const untouched = { ...unset, JOURNEY_AUTHORITY_PERMANENT: undefined };

// ── people, bookings and routes ─────────────────────────────────────────────────────────────────
const sam = fictionalCustomer(2);
const pat = fictionalCustomer(3);
type Person = typeof sam;
const first = (p: Person) => p.name.split(" ")[0];
const day = (n: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + n * 86_400_000));
type Leg = "outbound" | "return";
let n = 0;
async function book(returnJourney = false) {
  const c = fictionalCustomer(0);
  const reference = `LOCKTEST${++n}`;
  const b = {
    paymentReference: reference, checkoutId: `checkout-${n}`, amount: 120, currency: "GBP", amountPaidLabel: "£120.00", customerName: c.name, customerEmail: c.email, mobileNumber: c.mobile,
    tripLabel: "Transfer", pickupLabel: c.address, dropoffLabel: "Belfast International Airport", returnJourney, tripDate: day(20), tripTime: "10:00",
    ...(returnJourney ? { returnDate: day(25), returnTime: "18:00" } : {}), passengers: 1, suitcases: 1, status: "paid", createdAt: new Date().toISOString(), calendarEventIds: [],
  };
  await savePaidBookingRecord(kv, b as never);
  await createTrackingJobFromBooking(kv, { ...b, customerMobile: c.mobile } as never, reference);
  await saveBookingJob(kv, { ...b, id: reference, kind: "booking-request", customerMobile: c.mobile, vehicle: "", isAirportTrip: true } as never);
  const job = async (leg: Leg = "outbound") => (await findTrackingJobsByPaymentReference(kv, reference)).find((j) => (j.journeyLeg === "return" ? "return" : "outbound") === leg)!;
  const who = async (leg: Leg = "outbound") => { const j = await job(leg); return [j.assignedDriverName ?? null, j.assignmentStatus ?? null]; };
  const held = async (leg: Leg = "outbound") => { const h = await readHolder(db, reference, leg); return h && [h.kind, h.name, h.state]; };
  return { reference, job, who, held };
}
type Booking = Awaited<ReturnType<typeof book>>;
type Reply = { status: number; body: { error?: string; acceptUrl?: string; offerId?: string; ok?: boolean; needsDriver?: Array<{ reference: string; leg: string }>; offers?: unknown[] } };
const reply = async (r: Response): Promise<Reply> => ({ status: r.status, body: (await r.json()) as Reply["body"] });
const post = (body: object, headers: Record<string, string> = { "X-Owner-Key": "test-owner" }, path = "/x") => new Request(`https://worker.example${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const details = (p: Person, pay: string) => ({ driverFirstName: p.name, driverEmail: p.email, driverMobile: p.mobile, driverCarMake: "Skoda", driverCarModel: "Superb", driverCarColour: "Black", driverReg: "TST 1000", driverPayAmount: pay });
const ask = async (b: Booking, p: Person, leg: Leg = "outbound", e: object = env, pay = "40") => reply(await handleDriverAssignRequest(post({ token: (await b.job(leg)).token, ...details(p, pay) }), e as never, null));
const askWhole = async (b: Booking, p: Person, e: object = env) => reply(await handleBookingJobAssignDriverRequest(post({ id: b.reference, ...details(p, "40") }), e as never, null));
const takeBack = async (b: Booking, leg: Leg = "outbound", e: object = env) => reply(await handleDriverDeassignRequest(post({ token: (await b.job(leg)).token }), e as never, null));
const linkOf = (r: Reply) => new URL(r.body.acceptUrl!).searchParams.get("token")!;
const byLink = async (token: string, action = "accept", e: object = env) => reply(await handleDriverAcceptConfirmRequest(post({ token, action }, {}), e as never, null));
const myJobs = async (b: Booking, p: Person, action = "accept", leg: Leg = "outbound", e: object = env) =>
  reply(await handleDriverAssignmentResponseRequest(post({ token: (await b.job(leg)).token, action }, { "X-Driver-Session": await sessionFor(p) }), e as never, null));
const sessions = new Map<string, string>();
async function sessionFor(p: Person): Promise<string> {
  if (!sessions.has(p.name)) {
    const token = await createDriverPortalLink(kv, { profileKey: p.name.toLowerCase().replace(/\s+/g, "-"), driverName: p.name });
    const made = (await exchangeDriverPortalLink(kv, token)) as unknown as Record<string, unknown>;
    sessions.set(p.name, Object.values(made).find((v): v is string => typeof v === "string" && v.startsWith("dps_"))!);
  }
  return sessions.get(p.name)!;
}

const portalDeps = (e: object) => buildDriverJobsDeps(e as never, { ownerAuthorized: (r) => r.headers.get("X-Owner-Key") === "test-owner", corsHeaders: () => ({}) });
const portal = async (path: string, body: object | null, headers: Record<string, string> = { "X-Owner-Key": "test-owner" }, e: object = env) =>
  reply((await handleDriverJobsRequest(body ? post(body, headers, path) : new Request(`https://worker.example${path}`, { headers }), e as never, portalDeps(e)))!);

const LEE = { [DRIVER_ACCOUNT_SESSION_HEADER]: "dacc_lee" };
async function addPortalDriver() {
  const at = new Date().toISOString();
  sqlite.prepare("INSERT INTO drivers (id, name, email, mobile, status, available, vehicle_reg, vehicle_summary, created_at, updated_at) VALUES ('drv_lee', 'Lee Sample', 'lee@example.com', '07700 900888', 'approved', 1, 'TST 2000', 'Black Skoda', ?, ?)").run(at, at);
  for (const kind of ["operator_licence", "phv_driver_licence", "dvla_licence", "vehicle_licence", "insurance"])
    sqlite.prepare("INSERT INTO driver_documents (id, driver_id, kind, expires_on, status, submitted_at) VALUES (?, 'drv_lee', ?, ?, 'accepted', ?)").run(`doc_${kind}`, kind, day(400), at);
  sqlite.prepare("INSERT INTO driver_sessions (token_hash, driver_id, created_at, expires_at) VALUES (?, 'drv_lee', ?, ?)").run(await hashToken("dacc_lee"), at, new Date(Date.now() + 86_400_000).toISOString());
}
const leeAnswers = (offerId: string, action = "accept", e: object = env) => portal("/driver-portal/jobs/offer-response", { offerId, action }, LEE, e);
const offerTo = (b: Booking, leg: Leg = "outbound", e: object = env, mode = "fixed") => portal("/owner/driver-jobs/offers", { reference: b.reference, leg, mode, feePence: 4500, driverIds: ["drv_lee"] }, undefined, e);
const liveJobs = (b: Booking, leg: Leg = "outbound") => (sqlite.prepare("SELECT id FROM driver_jobs WHERE booking_reference = ? AND leg = ? AND status IN ('confirmed','on_the_way','arrived')").all(b.reference, leg) as Array<{ id: string }>);


const claims = (b: Booking, leg: Leg = "outbound") => sqlite.prepare("SELECT route, version, discrepancy FROM journey_claims WHERE booking_reference = ? AND leg = ? ORDER BY version").all(b.reference, leg) as Array<{ route: string; version: number; discrepancy: string }>;
const notices = (b: Booking) => sqlite.prepare("SELECT leg, state, reason FROM journey_notices WHERE booking_reference = ? ORDER BY leg").all(b.reference) as Array<{ leg: string; state: string; reason: string }>;
const customer = fictionalCustomer(0).email;
const toCustomer = () => outside.filter((o) => o.includes(customer) && /driver/i.test(o)).length;

async function main() {
  await addPortalDriver();

  // ── Off: nothing changes ─────────────────────────────────────────────────────────────────────
  {
    const before = sqlite.prepare("SELECT COUNT(*) AS n FROM journey_claims").get() as { n: number };
    const b = await book();
    const asked = await ask(b, sam, "outbound", off);
    assert.equal(asked.body.ok, true, JSON.stringify(asked.body));
    assert.equal((await byLink(linkOf(asked), "accept", off)).status, 200);
    assert.deepEqual(await b.who(), [sam.name, "accepted"]);
    assert.equal((await b.job()).assignmentVersion, undefined);
    assert.deepEqual(sqlite.prepare("SELECT COUNT(*) AS n FROM journey_claims").get(), before);
    ok("Switched off (the default), the routes work as today without the database");
  }

  // ── Each route on its own ────────────────────────────────────────────────────────────────────
  {
    const b = await book();
    const asked = await ask(b, sam);
    assert.deepEqual(await b.held(), ["driver", first(sam), "offered"]);
    assert.equal((await byLink(linkOf(asked))).status, 200);
    assert.deepEqual([await b.held(), await b.who()], [["driver", first(sam), "accepted"], [sam.name, "accepted"]]);
    assert.equal((await takeBack(b)).status, 200);
    assert.deepEqual([await b.held(), await b.who()], [["none", "", "open"], [null, null]]);
    await ask(b, pat);
    assert.equal((await myJobs(b, pat, "decline")).status, 200);
    assert.deepEqual(await b.held(), ["none", "", "open"]);
    await ask(b, pat);
    assert.equal((await myJobs(b, pat)).status, 200);
    assert.deepEqual([await b.held(), await b.who()], [["driver", first(pat), "accepted"], [pat.name, "accepted"]]);
    assert.deepEqual(claims(b).map((c) => c.route), ["driver.assign", "driver-accept.accept", "driver.deassign", "driver.assign", "driver.assignment.decline", "driver.assign", "driver.assignment.accept"]);
    const whole = await book();
    const w = await askWhole(whole, sam);
    assert.equal(w.body.ok, true, JSON.stringify(w.body));
    assert.equal((await byLink(linkOf(w))).status, 200);
    assert.deepEqual(await whole.held(), ["driver", first(sam), "accepted"]);
    ok("Ask, accept by email, take back, decline, accept in My Jobs and whole-booking: lock and job agree, with a full history");
  }
  {
    const b = await book();
    const o = await offerTo(b);
    assert.equal(o.status, 201, JSON.stringify(o.body));
    assert.deepEqual(await b.held(), ["portal_offer", "", "offered"]);
    assert.equal((await leeAnswers(o.body.offerId!)).status, 200);
    assert.deepEqual(await b.held(), ["portal", "Lee", "accepted"]);
    assert.equal(liveJobs(b).length, 1);
    assert.equal((await portal("/owner/driver-jobs/jobs/release", { jobId: liveJobs(b)[0].id, reason: "Change of plan" })).status, 200);
    assert.deepEqual(await b.held(), ["none", "", "open"]);
    const again = await offerTo(b);
    assert.equal((await portal("/owner/driver-jobs/offers/withdraw", { offerId: again.body.offerId })).status, 200);
    assert.deepEqual(await b.held(), ["none", "", "open"]);
    const third = await offerTo(b, "outbound", env, "direct");
    assert.equal((await leeAnswers(third.body.offerId!, "decline")).status, 200);
    assert.deepEqual(await b.held(), ["none", "", "open"]);
    const fourth = await offerTo(b);
    sqlite.prepare("UPDATE job_offers SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), fourth.body.offerId!);
    assert.equal((await ask(b, sam)).body.ok, true, "an offer that ran out doesn't block, even before it is tidied");
    await runDriverJobsMaintenance(env as never, portalDeps(env));
    assert.deepEqual(await b.held(), ["driver", first(sam), "offered"], "tidying the old offer doesn't take it off Sam");
    ok("Portal offer, accept, release, withdraw, decline and expiry each move the lock with the portal's own records");
  }

  // ── The two systems refuse each other ────────────────────────────────────────────────────────
  for (const seeded of ["by the lock", "from before the lock"] as const) {
    const before = seeded === "by the lock" ? env : untouched;
    const setUp = seeded === "by the lock" ? (f: () => Promise<void>) => f() : never;
    const emailed = await book();
    const inPortal = await book();
    let given: Reply | null = null;
    await setUp(async () => {
      await ask(emailed, sam, "outbound", before);
      given = await offerTo(inPortal, "outbound", before);
    });
    const o = await offerTo(emailed);
    assert.equal(o.status, 409);
    assert.match(o.body.error!, /asked to take this journey by email/);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM job_offers WHERE booking_reference = ?").get(emailed.reference)!.n, 0);
    assert.match((await ask(inPortal, sam)).body.error!, /on offer in the Driver Portal/);
    await setUp(async () => void (await leeAnswers(given!.body.offerId!, "accept", before)));
    outside = [];
    for (const r of [await ask(inPortal, sam), await askWhole(inPortal, sam)]) { assert.equal(r.status, 409); assert.match(r.body.error!, /Lee already has this journey/); }
    assert.equal(outside.length, 0, "a refused request emails nobody");
    assert.deepEqual(await inPortal.who(), [null, null]);
    ok(`Email and Driver Portal refuse each other's journeys, given out ${seeded}`);
  }

  // ── Two at the same moment ───────────────────────────────────────────────────────────────────
  {
    const a = await book();
    control(async () => void assert.equal((await offerTo(a)).status, 201));
    const lost = await ask(a, sam);
    assert.equal(lost.status, 409, "the offer got in first");
    assert.deepEqual([await a.held(), await a.who()], [["portal_offer", "", "offered"], [null, null]]);

    const c = await book();
    control(async () => void assert.equal((await ask(c, sam)).body.ok, true));
    assert.equal((await offerTo(c)).status, 409, "Sam was asked first");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM job_offers WHERE booking_reference = ?").get(c.reference)!.n, 0, "no offer was left behind");

    const d = await book();
    const od = (await offerTo(d)).body.offerId!;
    control(async () => void (await portal("/owner/driver-jobs/offers/withdraw", { offerId: od })));
    assert.equal((await leeAnswers(od)).status, 409);
    assert.deepEqual([liveJobs(d).length, await d.held()], [0, ["none", "", "open"]]);

    const f = await book();
    const of = (await offerTo(f)).body.offerId!;
    control(async () => void assert.equal((await leeAnswers(of)).status, 200));
    assert.equal((await leeAnswers(of)).status, 409, "a double tap in the portal");
    assert.equal(liveJobs(f).length, 1);

    const g = await book();
    const link = linkOf(await ask(g, sam));
    control(async () => void assert.equal((await takeBack(g)).status, 200));
    assert.equal((await byLink(link)).status, 409, "taken back as he accepted");
    assert.deepEqual([await g.held(), await g.who()], [["none", "", "open"], [null, null]]);

    const h = await book();
    const link2 = linkOf(await ask(h, sam));
    control(async () => void assert.equal((await ask(h, pat)).body.ok, true));
    assert.equal((await byLink(link2)).status, 409, "given to Pat as Sam accepted");
    assert.deepEqual(await h.who(), [pat.name, "pending"]);

    const i = await book();
    await ask(i, sam);
    control(async () => void assert.equal((await myJobs(i, sam)).status, 200));
    const r = await ask(i, pat);
    assert.equal(r.status, 409);
    assert.match(r.body.error!, /has accepted it/, "the owner is told Sam accepted, not silently overruled");
    assert.deepEqual(await i.who(), [sam.name, "accepted"]);
    assert.equal((await ask(i, pat)).body.ok, true, "having seen that, he can still give it to Pat");
    ok("Seven pairs of competing changes at the worst moment: one wins, the other is told, nothing is half done");
  }

  // ── Double taps and lost replies ─────────────────────────────────────────────────────────────
  {
    const b = await book();
    const link = linkOf(await ask(b, sam));
    outside = [];
    const both = await Promise.all([byLink(link), byLink(link)]);
    assert.ok(both.some((r) => r.status === 200));
    assert.deepEqual(await b.held(), ["driver", first(sam), "accepted"]);
    assert.equal(toCustomer(), 1, "one customer notice");
    assert.deepEqual(notices(b).map((x) => x.state), ["sent"]);

    const c = await book();
    const link2 = linkOf(await ask(c, sam));
    loseReply = true;
    assert.equal((await byLink(link2)).status, 200, "the database answered late, but the claim is found");
    assert.equal(claims(c).filter((x) => x.route === "driver-accept.accept").length, 1);

    const d = await book();
    await ask(d, sam);
    const token = (await d.job()).token;
    failPut = (key) => key.endsWith(token);
    await assert.rejects(() => myJobs(d, sam));
    failPut = null;
    assert.deepEqual([await d.held(), await d.who()], [["driver", first(sam), "accepted"], [sam.name, "pending"]], "the lock has it, the job copy is behind");
    const [shown] = (await jobsAsHeld(env as never, [await d.job()])).jobs;
    assert.equal(shown.assignmentStatus, "accepted", "the screen shows what the lock says");
    assert.equal((await myJobs(d, sam)).status, 200, "trying again finishes it");
    assert.deepEqual(await d.who(), [sam.name, "accepted"]);
    assert.equal(claims(d).filter((x) => x.route === "driver.assignment.accept").length, 1);
    ok("Double tap, lost reply and a failed save: one acceptance, one notice, and trying again completes it");
  }

  // ── Old links ────────────────────────────────────────────────────────────────────────────────
  {
    const b = await book();
    const old = linkOf(await ask(b, sam));
    const stale = new Map([...rows].filter(([k]) => k.includes(old)));
    const oldBooking = (await getBookingJob(kv, b.reference))!;
    await takeBack(b);
    await ask(b, sam);
    // The old link and the old booking record come back, as they can from an out-of-date copy.
    for (const [k, v] of stale) rows.set(k, v);
    await saveBookingJob(kv, oldBooking);
    const r = await byLink(old);
    assert.equal(r.status, 409);
    assert.match(r.body.error!, /no longer current/);
    assert.deepEqual(await b.who(), [sam.name, "pending"]);
    ok("A link from an earlier request is refused, even for the same driver and an out-of-date copy");
  }

  // ── Return bookings ──────────────────────────────────────────────────────────────────────────
  {
    const b = await book(true);
    const samLink = linkOf(await ask(b, sam, "outbound"));
    assert.equal((await offerTo(b, "return")).status, 201);
    assert.equal((await byLink(samLink)).status, 200);
    assert.deepEqual([await b.held("outbound"), await b.held("return")], [["driver", first(sam), "accepted"], ["portal_offer", "", "offered"]]);
    assert.deepEqual(await b.who("return"), [null, null]);
    const board = await portal("/owner/driver-jobs", null);
    assert.ok(!board.body.needsDriver!.some((x) => x.reference === b.reference), "neither journey is listed as needing a driver");
    await takeBack(b, "outbound");
    assert.deepEqual((await portal("/owner/driver-jobs", null)).body.needsDriver!.filter((x) => x.reference === b.reference).map((x) => x.leg), ["outbound"]);

    // A whole-booking claim takes both journeys or neither.
    const reference = b.reference;
    const both = await claimJourney(env, { reference, legs: ["outbound", "return"], to: { kind: "driver", id: pat.email, name: pat.name, state: "offered" }, actor: "owner", route: "test", decide: (h) => (h.kind === "none" ? null : { code: "taken", message: "taken" }), recorded: async () => NOBODY });
    assert.equal(both.ok, false);
    assert.deepEqual(await b.held("outbound"), ["none", "", "open"]);
    // An older link that covered both journeys: once one of them goes to Pat, it gets neither.
    const w = await book(true);
    assert.equal((await askWhole(w, sam)).status, 409, "separate journeys are assigned one at a time");
    assert.equal(await w.held("outbound"), null, "and that refusal claims nothing");
    await ask(w, sam, "outbound");
    const wLink = linkOf(await ask(w, sam, "return"));
    const { assignedLeg: _leg, ...wholeBooking } = (await getBookingJob(kv, w.reference))!;
    assert.equal((await ask(w, pat, "return")).body.ok, true);
    await saveBookingJob(kv, { ...wholeBooking, assignmentVersions: { outbound: 2, return: 2 } } as never);
    const before = [await readHolder(db, w.reference, "outbound"), await readHolder(db, w.reference, "return")];
    assert.equal((await byLink(wLink)).status, 409);
    assert.deepEqual([await readHolder(db, w.reference, "outbound"), await readHolder(db, w.reference, "return")], before, "same drivers, same versions");
    ok("Return bookings: each journey has its own lock, the board agrees, and a whole booking is all or nothing");
  }

  // ── An out-of-date save ──────────────────────────────────────────────────────────────────────
  {
    const b = await book();
    await ask(b, sam);
    const readEarlier = (await getTrackingJob(kv, (await b.job()).token))!;
    await takeBack(b);
    await ask(b, pat);
    await saveTrackingJob(kv, { ...readEarlier, driverLat: 54.6, driverLng: -5.9 } as never);
    const after = await b.job();
    assert.deepEqual([after.assignedDriverName, after.driverLat], [pat.name, 54.6], "the location is saved; the older driver isn't");
    const [fixed] = (await jobsAsHeld(env as never, [{ ...readEarlier }])).jobs;
    assert.equal(fixed.assignedDriverName, pat.name);
    ok("A location or reminder save that read the job earlier can't bring back the old driver");
  }

  // ── Records that disagree ────────────────────────────────────────────────────────────────────
  {
    const b = await book();
    await never(async () => {
      const o = await offerTo(b, "outbound", watching);
      await leeAnswers(o.body.offerId!, "accept", watching);
      assert.equal((await ask(b, sam, "outbound", watching)).body.ok, true, "observing refuses nothing");
      const report = (await authorityReport(watching)) as { conflicts: Array<{ reference: string }> };
      assert.ok(report.conflicts.some((x) => x.reference === b.reference), "the report lists it while it lasts");
    });
    assert.equal((await b.who())[0], sam.name, "today both can have it");
    const r = await takeBack(b);
    assert.equal(r.status, 409);
    assert.match(r.body.error!, /recorded for two drivers/);
    const before = await readHolder(db, b.reference, "outbound");
    for (const again of [await ask(b, pat), await myJobs(b, sam), await offerTo(b)]) assert.equal(again.status, 409, "still undecided after switching on, by every route");
    assert.deepEqual(await readHolder(db, b.reference, "outbound"), before, "nothing is guessed");
    assert.equal(liveJobs(b).length, 1);
    assert.equal((await portal("/owner/driver-jobs/jobs/release", { jobId: liveJobs(b)[0].id, reason: "Two drivers" })).status, 200);
    assert.equal((await ask(b, pat)).body.ok, true, "settled once one is released");
    ok("A journey already given to two drivers is shown as a conflict, never decided by guessing");
  }

  // ── The database is down ─────────────────────────────────────────────────────────────────────
  {
    const b = await book();
    const link = linkOf(await ask(b, sam));
    const free = await book();
    down = true;
    outside = [];
    for (const r of [await ask(free, sam), await askWhole(free, sam), await takeBack(b), await myJobs(b, sam), await byLink(link)]) {
      assert.equal(r.status, 503);
      assert.match(r.body.error!, /Nothing has been changed/);
    }
    down = false;
    assert.ok(!outside.some((o) => o.includes(sam.email) || o.includes(customer)), "no driver or customer is emailed");
    assert.deepEqual([await free.who(), await b.who()], [[null, null], [sam.name, "pending"]]);
    assert.equal((await byLink(link)).status, 200, "the same link works once it is back");
    const c = await book();
    control(async () => { down = true; });
    const mid = await ask(c, sam);
    assert.equal(mid.status, 503);
    assert.match(mid.body.error!, /couldn't confirm/, "it can't know, so it doesn't say nothing was changed");
    down = false;
    assert.deepEqual([await c.who(), (await c.held())?.[0]], [[null, null], "none"]);
    ok("Database down, before or during a change: nobody is assigned, nobody is emailed, and it works again afterwards");
  }

  // ── The customer notice ──────────────────────────────────────────────────────────────────────
  {
    const b = await book();
    await ask(b, sam);
    const at = async () => (await readHolder(db, b.reference, "outbound"))!.version;
    let sends = 0;
    const told: string[] = [];
    const notice = (version: number, result: { sent: boolean; reason?: string; refused?: boolean }, e: object = env) =>
      noticeOnce(e, { reference: b.reference, leg: "outbound", version }, async (stillHeld) => { if (!(await stillHeld())) return { sent: false, reason: "changed" }; sends++; return result; }, async (state) => void told.push(state));
    assert.equal((await notice(await at(), { sent: true })).reason, "changed", "not before the driver accepts");
    outside = [];
    await myJobs(b, sam);
    sqlite.prepare("DELETE FROM journey_notices WHERE booking_reference = ?").run(b.reference);
    const v = await at();
    await notice(v, { sent: false, reason: "no_customer_email" });
    await notice(v, { sent: false, reason: "send_failed", refused: true });
    await notice(v, { sent: false, reason: "send_failed" });
    assert.equal((await notice(v, { sent: true })).reason, "already_sent");
    assert.equal(sends, 3, "refused can be tried again; no clear answer can't");
    assert.deepEqual(told, ["refused", "unknown"], "the owner is told which");
    assert.equal(notices(b)[0].state, "unknown");

    // Reassigned at each moment: before the notice, and between claiming it and sending.
    const c = await book();
    await ask(c, sam);
    await myJobs(c, sam);
    const old = (await readHolder(db, c.reference, "outbound"))!.version;
    sqlite.prepare("DELETE FROM journey_notices WHERE booking_reference = ?").run(c.reference);
    let left = 0;
    const late = await noticeOnce(env, { reference: c.reference, leg: "outbound", version: old }, async (stillHeld) => {
      await ask(c, pat);
      if (!(await stillHeld())) return { sent: false, reason: "changed" };
      left++;
      return { sent: true };
    });
    assert.deepEqual([late.reason, left], ["changed", 0], "given to Pat just before it left: Sam's details don't go");
    assert.equal((await noticeOnce(env, { reference: c.reference, leg: "outbound", version: old }, async () => { left++; return { sent: true }; })).reason, "changed", "nor on a later try");
    await myJobs(c, pat);
    assert.equal((await noticeOnce(env, { reference: c.reference, leg: "outbound", version: old }, async () => { left++; return { sent: true }; })).reason, "changed", "nor once Pat has accepted");
    assert.equal(left, 0);

    // The Email Centre's own answers: a clear no, and one it is still following up.
    for (const [error, state] of [["Email Centre: failed (invalid address)", "refused"], ["Queued", "queued"]] as const) {
      const d = await book();
      await ask(d, sam);
      await myJobs(d, sam);
      sqlite.prepare("DELETE FROM journey_notices WHERE booking_reference = ?").run(d.reference);
      const version = (await readHolder(db, d.reference, "outbound"))!.version;
      const one = () => noticeOnce(env, { reference: d.reference, leg: "outbound", version }, async () => (state === "queued" ? { sent: false, reason: "queued" } : { sent: false, reason: "send_failed", refused: /^Email Centre: /.test(error) }));
      await one();
      assert.equal(notices(d)[0].state, state);
      if (state === "queued") assert.equal((await one()).reason, "already_sent", "left to the Email Centre");
    }

    down = true;
    for (const e of [env, record, unset, { ...env, DRIVER_DB: undefined }]) assert.equal((await notice(v, { sent: true }, e)).sent, false);
    down = false;
    assert.equal(sends, 3, "no database, no notice, whatever the setting");
    const report = JSON.stringify(await authorityReport(env));
    assert.ok(![sam, pat].some((p) => report.includes(p.email) || report.includes(first(p))), "the report names nobody");
    ok("A notice belongs to one acceptance: never for an earlier driver, never twice, and refused or unclear goes to the owner");
  }

  // ── Back to an earlier driver, and a message still waiting to go ─────────────────────────────
  {
    const b = await book();
    const accept = async (p: Person) => { await ask(b, p); outside = []; await myJobs(b, p); return toCustomer(); };
    assert.deepEqual([await accept(sam), await accept(pat), await accept(sam)], [1, 1, 1], "Sam, Pat, then Sam again: the customer is told each time");
    assert.equal(await accept(sam), 0, "the same driver twice running is told once");
    assert.ok(notices(b).every((x) => x.state === "sent"));

    // A message held by the Email Centre, and the journey changes before it goes.
    const job = await b.job();
    const v = (await readHolder(db, b.reference, "outbound"))!.version;
    const key = `customer-driver-details:latest:${b.reference}`;
    const tag = `${sam.email.toLowerCase()}#${v}#outbound#${b.reference}`;
    rows.set(key, tag);
    sqlite.prepare("UPDATE journey_notices SET state = 'queued', version = ? WHERE booking_reference = ?").run(v, b.reference);
    const waiting = () => driverDetailsStillCurrent(kv, `${b.reference}|${tag}`, env);
    const status = () => driverStatusStillCurrent(kv, `${job.token}|on_the_way|${job.assignmentVersion}`, env);
    rows.set([...rows.keys()].find((k) => k.endsWith(job.token) && /job/.test(k))!, JSON.stringify({ ...job, journeyStatus: "tracking" }));
    assert.deepEqual([(await waiting()).ok, (await status()).ok], [true, true]);
    down = true;
    await assert.rejects(waiting, "can't be checked, so the Email Centre keeps holding it");
    await assert.rejects(status);
    down = false;
    await takeBack(b);
    rows.set(key, tag); // The store still shows the old driver.
    assert.equal((await waiting()).ok, false, "the lock decides, so it never goes");
    assert.equal((await status()).ok, false);
    assert.ok(notices(b).some((x) => x.state === "not_sent" && x.reason === "superseded"));

    // The driver changes after the message has left.
    const c = await book();
    await ask(c, sam);
    await myJobs(c, sam);
    sqlite.prepare("DELETE FROM journey_notices WHERE booking_reference = ?").run(c.reference);
    const told: string[] = [];
    await noticeOnce(env, { reference: c.reference, leg: "outbound", version: (await readHolder(db, c.reference, "outbound"))!.version }, async () => { await ask(c, pat); return { sent: true }; }, async (x) => void told.push(x));
    assert.deepEqual(told, ["changed"], "the owner is asked to check with the customer");
    assert.match(notices(c)[0].reason, /driver changed/);
    ok("Back to an earlier driver tells the customer again; a waiting message is dropped or held; a change as it leaves goes to the owner");
  }

  // ── Driver updates and payments ──────────────────────────────────────────────────────────────
  {
    const b = await book();
    await ask(b, sam);
    await myJobs(b, sam);
    const token = (await b.job()).token;
    const drive = async (p: Person, action: string) => reply(await handleJourneyTransitionRequest(post({ token, action }, { "X-Driver-Session": await sessionFor(p) }), env as never, null));
    const share = async (active: boolean) => reply(await handleDriverSharingRequest(post({ token, active }, { "X-Driver-Session": await sessionFor(sam) }), env as never, null));
    const locate = async (session: string) => reply(await handleDriverLocationRequest(post({ token, lat: 54.6, lng: -5.9 }, { "X-Tracking-Session": session }), env as never, null));
    down = true;
    outside = [];
    const stopped = await drive(sam, "start_tracking");
    assert.equal(stopped.status, 503);
    assert.match(stopped.body.error!, /customer hasn't been told. The time has been noted/);
    assert.equal((await share(true)).status, 503);
    assert.ok(!outside.some((o) => o.includes(customer)));
    assert.equal((await b.job()).journeyStatus ?? "idle", "idle");
    down = false;
    assert.deepEqual(((await unconfirmedUpdates(kv, token)) as Array<{ action: string }>).map((x) => x.action).sort(), ["start_sharing", "start_tracking"]);

    const going = await drive(sam, "start_tracking");
    assert.equal(going.status, 200, JSON.stringify(going.body));
assert.equal((await share(true)).status, 200);
    const session = ((await reply(await handleJourneySessionRequest(post({ token }, { "X-Driver-Session": await sessionFor(sam) }), env as never, null))).body as unknown as { sessionToken: string }).sessionToken;
    const copy = rows.get([...rows.keys()].find((k) => k.endsWith(token) && /job/.test(k))!)!;
    const copyKey = [...rows.keys()].find((k) => k.endsWith(token) && /job/.test(k))!;
    down = true;
    assert.equal((await locate(session)).status, 503, "no location is shown while it can't be confirmed");
    assert.equal((await share(false)).status, 200, "a driver can always stop sharing");
    down = false;
    await ask(b, pat);
    rows.set(copyKey, copy); // Sam's phone and an out-of-date copy carry on.
    outside = [];
    assert.equal((await drive(sam, "arrived_pickup")).status, 409);
    const clock = Date.now;
    Date.now = () => clock() + 10_000; // Past the location rate limit.
    assert.equal((await reply(await handleDriverLocationRequest(post({ token, lat: 54.7, lng: -5.9 }, { "X-Tracking-Session": session }), env as never, null))).status, 409);
    Date.now = clock;
    assert.equal((await b.job()).driverLat, undefined);
    assert.ok(!outside.some((o) => o.includes(customer)), "the customer hears nothing from the old driver");

    const paid = async () => reply(await handleRecordDriverPaidRequest(post({ token, method: "cash" }), env as never, null));
    rows.set(copyKey, JSON.stringify({ ...JSON.parse(copy), journeyStatus: "completed", driverPayStatus: "unpaid" }));
    down = true;
    assert.equal((await paid()).status, 503);
    down = false;
    assert.match((await paid()).body.error!, /driver on this job has changed/, "no payment against an out-of-date driver");
    assert.equal((await b.who())[0], pat.name);

    ok("While the lock can't be read, and after a driver has changed: no customer update, location, status or payment from the old copy");
  }

  // ── Driver payments ──────────────────────────────────────────────────────────────────────────
  {
    const finished = async () => {
      const b = await book();
      await ask(b, sam, "outbound", env, "45");
      await myJobs(b, sam);
      const token = (await b.job()).token;
      const key = [...rows.keys()].find((x) => x.endsWith(token) && /job/.test(x))!;
      rows.set(key, JSON.stringify({ ...JSON.parse(rows.get(key)!), journeyStatus: "completed", driverPayStatus: "unpaid" }));
      return { b, token, key };
    };
    const pay = async (token: string, body: object = { method: "cash" }, e: object = env) => reply(await handleRecordDriverPaidRequest(post({ token, ...body }), e as never, null));
    const undo = async (token: string) => reply(await handleCorrectDriverPaidRequest(post({ token }), env as never, null));
    const kept = async (token: string) => (await driverPayments(env as never, { token } as never)).map((x) => [x.driverName, x.amountPence, x.method, x.providerReference ?? "", x.correctedAt ? "corrected" : "live"]);
    const shown = async (token: string) => getDurableDriverPay(kv, token);

    // The job goes to Pat as it's being marked as paid: Sam's payment stays his, and Pat isn't marked as paid.
    {
      const { b, token, key } = await finished();
      duringPut = { match: key, run: async () => void assert.equal((await ask(b, pat, "outbound", env, "60")).status, 200) };
      const r = await pay(token);
      assert.equal(duringPut, null);
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.match(r.body.error!, new RegExp(`payment to ${sam.name}.* is kept`));
      assert.deepEqual(await kept(token), [[sam.name, 4500, "cash", "", "live"]]);
      assert.deepEqual([(await b.job()).assignedDriverName, (await b.job()).driverPayStatus === "paid"], [pat.name, false]);
      const list = await shown(token);
      assert.deepEqual([list?.driverName, list?.driverPayAmountPence, list?.status], [pat.name, 6000, "unpaid"], "what's owed to Pat is on the pay list, and nothing of Sam's");
    }
    // Once it's marked, the job can't be given away: at the pay list, or just after it.
    for (const match of ["pay list", "index"]) {
      const { b, token } = await finished();
      duringPut = { match: match === "index" ? DRIVER_PAY_INDEX_KEY : driverPayJourneyKey(token), run: async () => void assert.equal((await ask(b, pat, "outbound", env, "60")).status, 409) };
      assert.equal((await pay(token)).status, 200, match);
      assert.equal(duringPut, null, match);
      const list = await shown(token);
      assert.deepEqual([list?.driverName, list?.status, (await b.job()).assignedDriverName], [sam.name, "paid", sam.name]);
    }
    // The pay list written from a copy read before the job moved, before, during and after the move: Pat's entry stands.
    for (const when of ["before", "pay list", "index"]) {
      const { b, token } = await finished();
      const old = { ...(await b.job()), driverPayStatus: "paid", driverPayMethod: "cash", driverPayPaidAt: new Date().toISOString() };
      const move = async () => void assert.equal((await ask(b, pat, "outbound", env, "60")).status, 200);
      if (when === "before") await move();
      else duringPut = { match: when === "index" ? DRIVER_PAY_INDEX_KEY : driverPayJourneyKey(token), run: move };
      assert.equal(await syncDurableDriverPayFromTracking(kv, old as never, env), false, when);
      assert.equal(duringPut, null, when);
      const list = await shown(token);
      assert.deepEqual([list?.driverName, list?.driverPayAmountPence, list?.status], [pat.name, 6000, "unpaid"], when);
    }

    // Given to Pat just before the record is written: nothing is recorded for Sam.
    {
      const { b, token } = await finished();
      const before = paidJourney(await b.job());
      await ask(b, pat, "outbound", env, "60");
      assert.equal(await recordPayment(env as never, before, { amountPence: 4500, method: "cash", paidAt: new Date().toISOString() }), null);
      assert.deepEqual(await kept(token), []);
    }

    // Two different payments at the same moment, then again: one record, and the other is told what it says.
    {
      const { token } = await finished();
      const both = await Promise.all([pay(token, { method: "cash" }), pay(token, { method: "bank transfer", reference: "INVENTED-1" })]);
      assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], JSON.stringify(both.map((r) => r.body.error)));
      assert.match(both.find((r) => r.status === 409)!.body.error!, /already recorded as £45\.00 by (cash|bank transfer \(INVENTED-1\))\./);
      const [record] = await kept(token);
      assert.equal((await kept(token)).length, 1);
      const list = (await shown(token))!;
      assert.deepEqual([list.status, list.paymentMethod, list.paymentReference ?? ""], ["paid", record[2], record[3]], "the pay list says what the record says");
      const again = record[2] === "cash" ? { method: "cash" } : { method: "bank transfer", reference: "INVENTED-1" };
      assert.equal((await pay(token, again)).status, 200, "the same again is the same payment");
      assert.equal((await pay(token, { method: "other" })).status, 409, "a different one is refused, not written over it");
      assert.equal((await kept(token)).length, 1);

      // Corrected, then recorded properly: both stay on the record.
      assert.equal((await undo(token)).status, 200);
      assert.equal((await pay(token, { method: "other", reference: "INVENTED-2" })).status, 200);
      assert.deepEqual((await kept(token)).map((x) => x.slice(2)).sort(), [[...record.slice(2, 4), "corrected"], ["other", "INVENTED-2", "live"]].sort());

      // Once the live job has expired, the same record is still the one that counts.
      for (const k of [...rows.keys()]) if (k.endsWith(token) && k !== driverPayJourneyKey(token)) rows.delete(k);
      assert.equal(await getTrackingJob(kv, token), null);
      assert.equal((await pay(token, { method: "cash" })).status, 409);
      assert.equal((await pay(token, { method: "other", reference: "INVENTED-2" })).status, 200);
      assert.equal((await undo(token)).status, 200);
      const later = await Promise.all([pay(token, { method: "cash" }), pay(token, { method: "other" })]);
      assert.deepEqual(later.map((r) => r.status).sort(), [200, 409]);
      assert.equal((await kept(token)).filter((x) => x[4] === "live").length, 1, "never two live payments for one piece of work");
    }

    // A correction from a copy that's out of date changes nothing.
    {
      const { b, token, key } = await finished();
      assert.equal((await recordPayment(env as never, paidJourney(await b.job()), { amountPence: 4500, method: "cash", paidAt: new Date().toISOString() }))!.same, true);
      const old = JSON.stringify({ ...(await b.job()), driverPayStatus: "paid", driverPayMethod: "cash", driverPayPaidAt: new Date().toISOString() });
      assert.equal((await ask(b, pat, "outbound", env, "60")).status, 200);
      rows.set(key, old);
      const r = await undo(token);
      assert.deepEqual([r.status, await kept(token), (await b.job()).assignedDriverName], [409, [[sam.name, 4500, "cash", "", "live"]], pat.name], JSON.stringify(r.body));
    }

    // The job's save fails after the record is made: trying again finishes it with the first facts.
    {
      const { b, token, key } = await finished();
      failPut = (k) => k === key;
      await assert.rejects(() => pay(token));
      failPut = null;
      assert.equal((await kept(token)).length, 1);
      assert.equal((await pay(token, { method: "other" })).status, 409);
      assert.equal((await pay(token)).status, 200);
      assert.deepEqual([(await b.job()).driverPayStatus, (await kept(token)).length], ["paid", 1]);
    }

    // No answer, or no database
    {
      const { b, token } = await finished();
      const job = await b.job();
      const facts = { amountPence: 4500, method: "cash", paidAt: new Date().toISOString() };
      await assert.rejects(() => recordPayment({ ...env, DRIVER_DB: { prepare: () => ({ bind: () => ({ run: async () => { throw new Error("no answer"); }, first: async () => { throw new Error("no answer"); } }) }) } } as never, paidJourney(job), facts), "never called saved or not saved");
      down = true;
      assert.equal((await pay(token)).status, 503);
      down = false;
      assert.deepEqual([(await b.job()).driverPayStatus, await kept(token)], ["unpaid", []]);
      assert.equal((await pay(token)).status, 200);
      down = true;
      assert.equal((await undo(token)).status, 503, "no correction either");
      down = false;
      assert.deepEqual([(await b.job()).driverPayStatus, await kept(token)], ["paid", [[sam.name, 4500, "cash", "", "live"]]]);
    }

    // The facts can't be edited, removed, or given contact details.
    assert.throws(() => sqlite.exec("UPDATE journey_payments SET amount_pence = 1, corrected_at = 'x' WHERE corrected_at = ''"), /only be corrected/);
    assert.throws(() => sqlite.exec("UPDATE journey_payments SET corrected_at = 'x' WHERE corrected_at <> ''"), /only be corrected/);
    assert.throws(() => sqlite.exec("DELETE FROM journey_payments"), /6 years/);
    const all = JSON.stringify(sqlite.prepare("SELECT * FROM journey_payments").all());
    for (const p of [sam, pat]) assert.ok(!all.includes(p.email) && !all.includes(p.mobile));
    ok("Driver payments: one record per acceptance, kept with its driver through a reassignment, a clash, a failed save and an expired job");
  }

  // ── Observation only ─────────────────────────────────────────────────────────────────────────
  await never(async () => {
    const b = await book();
    assert.equal((await offerTo(b, "outbound", watching)).status, 201);
    assert.equal((await ask(b, sam, "outbound", watching)).body.ok, true, "observing refuses nothing");
    const noted = (await authorityReport(watching)) as { mode: string; discrepancies: Array<{ reference: string; discrepancy: string }> };
    assert.equal(noted.mode, "record");
    assert.equal(noted.discrepancies.find((x) => x.reference === b.reference)!.discrepancy, "portal_offer_open");
    const c = await book();
    down = true;
    assert.equal((await ask(c, sam, "outbound", watching)).body.ok, true, "observing never stops a job");
    down = false;
    // What was observed isn't trusted later: Sam was taken off while the database was away.
    const d = await book();
    await ask(d, sam, "outbound", watching);
    down = true;
    await takeBack(d, "outbound", watching);
    down = false;
    assert.deepEqual(await d.held(), ["driver", first(sam), "offered"]);
    assert.equal((await ask(d, pat)).body.ok, true, "switching on reads today's records afresh");
    assert.deepEqual(await d.held(), ["driver", first(pat), "offered"]);
    ok("Observation only: notes differences, refuses nothing, and is never trusted over today's records");
  });

  // ── Switching back ───────────────────────────────────────────────────────────────────────────
  for (const [setting, e] of [["guarded", guarded], ["record", record], ["unset", unset]] as const) {
    const given = await book();
    const offer = await offerTo(given);
    await leeAnswers(offer.body.offerId!);
    const emailed = await book();
    const link = linkOf(await ask(emailed, sam));
    const open = await book();
    const waiting = (await offerTo(open)).body.offerId!;
    assert.equal((await ask(given, sam, "outbound", e)).status, 409, "a locked journey is still honoured");

    for (const why of ["database down", "no binding"]) {
      const broken = why === "no binding" ? { ...e, DRIVER_DB: undefined } : e;
      down = why === "database down";
      outside = [];
      const fresh = await book();
      for (const r of [await ask(given, sam, "outbound", broken), await ask(fresh, sam, "outbound", broken), await takeBack(emailed, "outbound", broken), await myJobs(emailed, sam, "accept", "outbound", broken), await byLink(link, "accept", broken)])
        assert.equal(r.status, 503, `${setting}, ${why}`);
      const list = await jobsAsHeld(broken as never, [await emailed.job()]);
      assert.equal(list.confirmed, false, "the screen has to say drivers can't be confirmed");
      down = false;
      assert.ok(!outside.some((o) => o.includes(sam.email) || o.includes(customer)), "nobody is emailed");
      assert.deepEqual([await fresh.who(), await emailed.who(), await given.held()], [[null, null], [sam.name, "pending"], ["portal", "Lee", "accepted"]]);
    }
    // The outage starts while the portal acceptance is being written.
    control(async () => { down = true; });
    await leeAnswers(waiting, "accept", e);
    down = false;
    assert.deepEqual([liveJobs(open).length, (await open.held())![0]], [0, "portal_offer"], "no portal job without its claim");

    // The store's copy of the mark is missing, out of date or unreadable, and the database comes and goes.
    const mark = rows.get(MARK)!;
    rows.delete(MARK);
    for (const d of [false, true]) { down = d; assert.equal(await authorityMode(e), "guarded", `${setting}: needs nothing but the setting`); }
    const late = await book();
    for (const r of [await ask(late, sam, "outbound", e), await myJobs(emailed, sam, "accept", "outbound", e)]) assert.equal(r.status, 503);
    down = false;
    // Without the setting (an older version of the site), the database still shows it, and so does the mark.
    assert.equal(await authorityMode({ ...e, JOURNEY_AUTHORITY_PERMANENT: undefined }), "guarded");
    rows.set(MARK, mark);
    down = true;
    assert.equal(await authorityMode({ ...e, JOURNEY_AUTHORITY_PERMANENT: undefined }), "guarded");
    down = false;
    failGet = true;
    assert.equal(await authorityMode({ ...e, JOURNEY_AUTHORITY_PERMANENT: undefined }), "guarded", "if it can't be told, it is treated as enforced before");
    failGet = false;
    ok(`Switched back to ${setting}: locked journeys are honoured, and an outage straight afterwards still stops every change`);
  }

  // ── An answer that never comes ───────────────────────────────────────────────────────────────
  {
    const b = await book();
    const link = linkOf(await ask(b, sam));
    loseReply = true;
    afterLost = () => { down = true; };
    const r = await byLink(link);
    down = false;
    assert.equal(r.status, 503);
    assert.match(r.body.error!, /couldn't confirm/);
    assert.ok(!/Nothing has been changed/.test(r.body.error!));
    assert.deepEqual(await b.held(), ["driver", first(sam), "accepted"], "it had gone through");
    assert.equal((await byLink(link)).status, 200, "the same link then finishes it");
    assert.deepEqual(await b.who(), [sam.name, "accepted"]);
    assert.equal(claims(b).filter((x) => x.route === "driver-accept.accept").length, 1);
    ok("Saved but never answered: it says it can't confirm, and trying again completes it once");
  }

  // ── A save overlapping a newer claim ─────────────────────────────────────────────────────────
  {
    const b = await book();
    await ask(b, sam);
    const job = (await getTrackingJob(kv, (await b.job()).token))!;
    // The location save has checked and is writing Sam's copy when the journey goes to Pat.
    duringPut = { match: job.token, run: async () => { await takeBack(b); await ask(b, pat); } };
    await saveTrackingJob(kv, { ...job, driverLat: 54.6 } as never);
    assert.equal((await b.who())[0], sam.name, "the copy can lose this race, which is why it never decides anything");
    const held = await jobAsHeld(env as never, await b.job());
    assert.equal(held.job.assignedDriverName, pat.name, "screens, reminders and alerts use the lock");
    assert.equal((await myJobs(b, sam)).status, 403, "Sam can't act on it");
    assert.equal((await ask(b, sam)).status, 409, "and the owner is shown Pat before changing it");
    assert.equal((await b.who())[0], pat.name, "the copy is put right");

    // Same driver, newer terms: the copy is still out of date.
    const c = await book();
    await ask(c, sam, "outbound", env, "40");
    const earlier = (await getTrackingJob(kv, (await c.job()).token))!;
    await ask(c, sam, "outbound", env, "55");
    const now = (await jobAsHeld(env as never, { ...earlier, driverPayStatus: "paid" } as never)).job;
    assert.match(String(now.driverPayAmount), /55/);
    assert.equal(now.driverPayStatus, "paid", "a payment record for the same driver stays");
    ok("A save that overlaps a newer claim can spoil the copy but not the lock, and every reader gets the lock's driver");
  }

  // ── Who a driver is ──────────────────────────────────────────────────────────────────────────
  {
    const id = async (b: Booking) => (await readHolder(db, b.reference, "outbound"))!.id;
    const twin = { ...pat, name: sam.name };
    const [a, b, c] = [await book(), await book(), await book()];
    await ask(a, sam);
    await ask(b, twin);
    await ask(c, sam);
    assert.notEqual(await id(a), await id(b), "same name, different drivers");
    assert.equal(await id(a), await id(c), "one driver, one ID");
    assert.match(await id(a), /^drv_[0-9a-f-]{36}$/);

    for (const reference of ["NAMEONLY1", "NAMEONLY2"])
      await claimJourney(env, { reference, legs: ["outbound"], to: { kind: "driver", id: "", name: sam.name, state: "offered" }, tripDate: day(20), actor: "owner", route: "test", decide: () => null, recorded: async () => NOBODY });
    const [n1, n2] = [(await readHolder(db, "NAMEONLY1", "outbound"))!.id, (await readHolder(db, "NAMEONLY2", "outbound"))!.id];
    assert.ok(n1 !== n2 && n1 !== (await id(a)), "a name alone never links two journeys");

    const link = linkOf(await ask(await book(), sam));
    const other = await book();
    const otherLink = linkOf(await ask(other, sam));
    await byLink(link);
    assert.deepEqual(await other.who(), [sam.name, "pending"], "an answer covers its own journey only");
    await byLink(otherLink);
    // Asked again after accepting: the earlier link isn't a repeat of the new request.
    const stale = new Map([...rows].filter(([k]) => k.includes(otherLink)));
    const oldBooking = (await getBookingJob(kv, other.reference))!;
    await ask(other, sam);
    await myJobs(other, sam);
    for (const [k, v] of stale) rows.set(k, v);
    await saveBookingJob(kv, { ...oldBooking, driverAssignmentStatus: "pending", driverAcceptToken: otherLink, assignmentVersions: { outbound: 2 } } as never);
    assert.equal((await byLink(otherLink)).status, 409, "a repeat is only a repeat of its own request");

    const people = [sam, pat].flatMap((p) => [p.email, p.name, p.mobile, first(p)]);
    const dump = (table: string) => JSON.stringify(sqlite.prepare(`SELECT * FROM ${table}`).all());
    for (const table of ["journey_claims", "journey_notices", "journey_driver_ids"]) for (const x of [...people, "Lee"]) assert.ok(!dump(table).includes(x), `${table} holds no driver's details`);
    assert.ok(!/driverPayStatus|driverPayMethod|ProviderReference/.test(dump("journey_holders")), "no payment records on the lock");
    const later = (days: number, hour = 12) => new Date(`${day(days)}T${String(hour).padStart(2, "0")}:00:00Z`);
    const tidy = async (at: Date) => { for (let i = 0; i < 12; i++) await keepLockTidy(env, at); };
    await tidy(later(40));
    assert.ok(dump("journey_holders").includes(sam.email), "kept until 30 days after the trip");
    sqlite.exec("BEGIN");
    // The trip is moved to three months later after the driver was assigned.
    const moved = (await getTrackingJob(kv, (await c.job()).token))!;
    await saveTrackingJob(kv, { ...moved, tripDate: day(110) } as never);
    failGet = true;
    await assert.rejects(() => keepLockTidy(env, later(60)), "if the trip can't be read, nothing is cleared");
    failGet = false;
    assert.ok(dump("journey_holders").includes(sam.email));
    await keepLockTidy(env, later(60));
    const left = sqlite.prepare("SELECT COUNT(*) AS n FROM journey_holders WHERE holder_name <> ''").get()!.n as number;
    const all = sqlite.prepare("SELECT COUNT(*) AS n FROM journey_holders").get()!.n as number;
    assert.ok(all - left <= 60, "a few at a time");
    await tidy(later(60));
    const names = sqlite.prepare("SELECT booking_reference AS r FROM journey_holders WHERE holder_name <> ''").all() as Array<{ r: string }>;
    assert.deepEqual(names.map((x) => x.r).filter((r) => !r.startsWith("NAMEONLY")), [c.reference], "everything past is cleared, and the trip that moved is not");
    assert.equal((await jobAsHeld(env as never, { ...(await a.job()), assignmentVersion: 1 } as never)).job.assignedDriverName, sam.name, "a cleared row wipes nothing");
    // The driver, or the date, changes while the clean-up is looking the trip up: that change stands.
    for (const change of ["driver", "date"]) {
      const r = await book();
      await ask(r, sam);
      sqlite.prepare("UPDATE journey_holders SET keep_until = ? WHERE booking_reference = ?").run(day(1), r.reference);
      duringGet = { match: r.reference, run: async () => {
        if (change === "driver") await ask(r, pat);
        else sqlite.prepare("UPDATE journey_holders SET keep_until = ? WHERE booking_reference = ?").run(day(300), r.reference);
      } };
      const atClean = new Date(`${day(60)}T12:00:00Z`);
      sqlite.exec("SAVEPOINT others; UPDATE journey_holders SET keep_until = '9999-01-01' WHERE booking_reference <> '" + r.reference + "'");
      await keepLockTidy(env, atClean);
      assert.equal(duringGet, null, change);
      const row = sqlite.prepare("SELECT details, keep_until FROM journey_holders WHERE booking_reference = ?").get(r.reference) as { details: string; keep_until: string };
      sqlite.exec("ROLLBACK TO others; RELEASE others");
      if (change === "driver") assert.ok(row.details.includes(pat.email), "Pat's details aren't cleared with Sam's");
      else assert.deepEqual([row.keep_until, row.details !== "{}"], [day(300), true]);
    }
    // Nor is a date that isn't one.
    {
      const r = await book();
      await ask(r, sam);
      await saveTrackingJob(kv, { ...(await r.job()), tripDate: "2027-13-45" } as never);
      sqlite.prepare("UPDATE journey_holders SET keep_until = ? WHERE booking_reference = ?").run(day(1), r.reference);
      await tidy(later(60));
      assert.ok((sqlite.prepare("SELECT details FROM journey_holders WHERE booking_reference = ?").get(r.reference) as { details: string }).details.includes(sam.email));
      rows.delete([...rows.keys()].find((x) => JSON.stringify(rows.get(x)).includes("2027-13-45"))!);
    }
    // A trip that can't be found isn't proof that it's over.
    sqlite.prepare("UPDATE journey_holders SET details = ?, holder_name = 'Kept', keep_until = ? WHERE booking_reference = 'NAMEONLY1'").run('{"assignedDriverName":"Kept"}', day(30));
    await tidy(later(60));
    assert.ok(dump("journey_holders").includes("Kept"), "not found: kept, and looked for again later");
    await tidy(later(560));
    assert.ok(dump("journey_holders").includes("Kept"), "a trip can be booked 18 months ahead, so not before that");
    await tidy(later(660));
    assert.ok(!dump("journey_holders").includes("Kept"), "but not for ever");
    await tidy(later(200));
    const claimsLeft = () => sqlite.prepare("SELECT COUNT(*) AS n FROM journey_claims").get()!.n as number;
    assert.ok(claimsLeft() > 0);
    assert.throws(() => sqlite.exec("DELETE FROM journey_claims"), /kept for 400 days/);
    sqlite.exec("DROP TRIGGER journey_claims_no_delete; DROP TRIGGER journey_claims_no_update");
    await tidy(later(1200, 12));
    assert.ok(claimsLeft() > 0, "deleting runs at night only");
    await keepLockTidy(env, later(1200, 3));
    for (const t of ["journey_holders", "journey_claims", "journey_notices", "journey_driver_ids"]) assert.equal(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${t}${t === "journey_driver_ids" ? " WHERE kind <> 'key'" : ""}`).get()!.n, 0, `${t} is emptied in the end`);
    sqlite.exec("ROLLBACK");
    await saveTrackingJob(kv, moved);
    // The stored alias is keyed: the plain hash of the address isn't there.
    const plain = createHash("sha256").update(`email:${sam.email}`).digest("hex");
    assert.ok(!dump("journey_driver_ids").includes(plain));
    // Another key would make every driver look new, so nothing is claimed with it, and the right one still works.
    const claimed = sqlite.prepare("SELECT COUNT(*) AS n FROM journey_claims").get()!.n;
    const other2 = await book();
    assert.equal((await ask(other2, sam, "outbound", { ...env, PROMO_HASH_SECRET: "a-different-invented-secret" })).status, 503);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM journey_claims").get()!.n, claimed);
    assert.equal((await ask(other2, sam)).body.ok, true);
    // An old link for a trip long past, after its rows are gone.
    const gone = await book();
    const goneLink = linkOf(await ask(gone, sam));
    await saveBookingJob(kv, { ...(await getBookingJob(kv, gone.reference))!, tripDate: day(-40) } as never);
    sqlite.prepare("DELETE FROM journey_holders WHERE booking_reference = ?").run(gone.reference);
    assert.equal((await byLink(goneLink)).status, 409, "an old link can't bring a past trip back");
    const noKey = { ...env, PROMO_HASH_SECRET: undefined };
    assert.equal((await ask(await book(), sam, "outbound", noKey)).status, 503, "no key, no claim");
    assert.equal((await ask(await book(), sam, "outbound", { ...env, PROMO_HASH_SECRET: "short" })).status, 503, "nor with a weak one");
    assert.equal((await ask(await book(), sam, "outbound", { ...env, JOURNEY_AUTHORITY_PERMANENT: undefined })).status, 503, "and no enforcing without the permanent setting");
    ok("Drivers have random IDs, never names; the history holds no personal details; contact details are cleared after the trip");
  }

  // ── The schema ───────────────────────────────────────────────────────────────────────────────
  {
    const sql = readFileSync("workers/addresses/migrations/driver-db/0011_journey_authority.sql", "utf8");
    sqlite.exec(sql);
    assert.throws(() => sqlite.exec("DELETE FROM journey_claims"), /400 days/);
    assert.ok(!/^JOURNEY_AUTHORITY/m.test(readFileSync("workers/addresses/wrangler.toml", "utf8")), "not switched on anywhere");
    assert.ok(!/\b(ALTER|DROP)\b/.test(sql.replace(/--.*$/gm, "")), "additive only");
    ok("Migration 0011 only adds tables and can run twice; the history can't be edited; the lock is off");
  }
  console.log(`\ncheck-journey-authority: all ${passed} groups passed.`);
}
/** Lets another route in just before the next change is written. */
function control(f: () => Promise<void>) { beforeBatch = f; }
main().catch((error) => { console.error(error); process.exit(1); });
